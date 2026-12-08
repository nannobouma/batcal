/**
 * battery-sim.js
 * Simuleert een thuisbatterij op basis van kwartierdata.
 *
 * Strategie VAST TARIEF:
 *   - Zonne-surplus → opslaan in batterij
 *   - Tekort → batterij ontladen
 *   - Nooit laden uit of leveren aan het net
 *
 * Strategie DYNAMISCH TARIEF:
 *   De batterij wordt zo ingezet dat de totale stroomkosten over de hele periode
 *   minimaal zijn, met voorkennis van prijzen en eigen verbruik (dynamisch
 *   programmeren over de laadtoestand). Afname kost EPEX + opslag, teruglevering
 *   levert de kale EPEX-prijs op. Daaruit volgt vanzelf:
 *   - zonne-surplus opslaan als dat later meer oplevert dan nu terugleveren;
 *   - uit het net laden als het prijsverschil groter is dan opslag + rendementsverlies;
 *   - (optioneel) uit de batterij terugleveren aan het net op dure momenten.
 *   Optioneel wordt de energiebelasting verrekend over stroom die de batterij
 *   weer teruglevert (toekomstige regeling).
 */

/** Aantal stappen waarin de laadtoestand voor de planning wordt verdeeld. */
const DYN_SOC_STEPS = 40;

/**
 * @param {Array}  data      - [{timestamp: Date, delivered: kWh, returned: kWh}]
 * @param {Object} params    - Configuratieparameters
 * @param {Map}    priceMap  - Map<timestamp_ms, EUR/kWh> of null voor vast tarief
 */
function simulateBattery(data, params, priceMap = null) {
  const {
    capacity,
    investment,
    efficiency,
    fixedPrice,
    feedInPrice,
    lifetimeYears,
    dynamicMode,
    storageCost = 0.12,
    allowExport = false,   // batterij mag aan het net leveren (alleen dynamisch)
    taxExempt   = false,   // energiebelasting verrekenen over teruggeleverde batterijstroom
    energyTax   = 0,       // €/kWh incl. btw, onderdeel van storageCost
    tradeMargin = 0,       // minimale marge per kWh voor terugleveren uit de batterij
  } = params;

  const chargeEff    = Math.sqrt(efficiency);
  const dischargeEff = Math.sqrt(efficiency);
  // Max laad/ontlaadsnelheid: 1C per uur = capacity/4 per kwartier
  const maxRatePerInterval = capacity / 4;

  const n   = data.length;
  const dyn = !!(dynamicMode && priceMap);
  const refundRate = (dyn && allowExport && taxExempt)
    ? Math.max(0, Math.min(energyTax, storageCost)) : 0;

  // Prijs per kwartier (EPEX bij dynamisch, anders het vaste tarief)
  const prices = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    prices[i] = getPrice(data[i].timestamp.getTime(), priceMap, fixedPrice);
  }

  // Verrekening van energiebelasting geldt alleen voor stroom die uit het net is
  // geladen. De planning schat per dag in welk deel van de batterij-inhoud uit het
  // net komt: op een dag waarop zonne-surplus de batterij al vult, is dat (bijna) niets.
  let exportBonus = null;
  if (dyn && allowExport) {
    exportBonus = new Float64Array(n).fill(-tradeMargin);
    if (refundRate > 0) {
      const surplusPerDay = {};
      for (let i = 0; i < n; i++) {
        const key = formatDayKey(data[i].timestamp);
        surplusPerDay[key] = (surplusPerDay[key] || 0) + data[i].returned;
      }
      for (let i = 0; i < n; i++) {
        const surplus  = surplusPerDay[formatDayKey(data[i].timestamp)];
        const gridPart = Math.max(0, 1 - surplus * chargeEff / capacity);
        exportBonus[i] = refundRate * gridPart - tradeMargin;
      }
    }
  }

  const planner = dyn
    ? buildDynamicPlanner(data, prices, {
        capacity, chargeEff, dischargeEff, maxRate: maxRatePerInterval,
        storageCost, allowExport, exportBonus,
      })
    : null;

  let soc     = 0;
  let socGrid  = 0;  // deel van de laadtoestand dat uit het net is geladen
  let socSolar = 0;  // deel dat uit eigen zonne-surplus komt

  const MAX_STORED = 366 * 96;
  const storedIntervals = [];

  const monthly = {};
  let totalCostRef     = 0;
  let totalCostBat     = 0;
  let totalCharged     = 0;
  let totalDischarged  = 0;   // uit de batterij naar eigen verbruik
  let totalGridCharged = 0;   // uit het net de batterij in
  let totalExported    = 0;   // uit de batterij naar het net
  let totalRefundKwh   = 0;   // daarvan eerder uit het net geladen
  let totalRefund      = 0;   // verrekende energiebelasting (€)

  for (let i = 0; i < n; i++) {
    const interval = data[i];
    const price    = prices[i];

    let fromSolar = 0;  // kWh surplus de batterij in
    let fromGrid  = 0;  // kWh uit het net de batterij in
    let toLoad    = 0;  // kWh uit de batterij naar eigen verbruik
    let toGrid    = 0;  // kWh uit de batterij naar het net

    if (dyn) {
      // ── Dynamisch: volg de kosten-optimale planning ───────────────────────
      const next  = planner.next(i, soc);
      const delta = next - soc;
      if (delta > 1e-9) {
        const input = delta / chargeEff;
        fromSolar = Math.min(input, interval.returned);
        fromGrid  = input - fromSolar;
      } else if (delta < -1e-9) {
        const output = -delta * dischargeEff;
        toLoad = Math.min(output, interval.delivered);
        toGrid = output - toLoad;
      }
      soc = Math.min(capacity, Math.max(0, next));
    } else {
      // ── Vast tarief: surplus opslaan, tekort uit de batterij ──────────────
      if (interval.returned > 0 && soc < capacity) {
        fromSolar = Math.min(interval.returned, maxRatePerInterval, (capacity - soc) / chargeEff);
        soc = Math.min(capacity, soc + fromSolar * chargeEff);
      }
      if (interval.delivered > 0 && soc > 0) {
        toLoad = Math.min(interval.delivered, soc * dischargeEff, maxRatePerInterval);
        soc = Math.max(0, soc - toLoad / dischargeEff);
      }
    }

    // ── Herkomst van de batterij-inhoud bijhouden ───────────────────────────
    // Eigen verbruik gebruikt eerst opgeslagen zonnestroom, teruglevering eerst
    // stroom die uit het net is geladen.
    let gridExported = 0;
    if (dyn) {
      socGrid  += fromGrid  * chargeEff;
      socSolar += fromSolar * chargeEff;

      const loadDraw      = toLoad / dischargeEff;
      const solarForLoad  = Math.min(socSolar, loadDraw);
      socSolar -= solarForLoad;
      socGrid   = Math.max(0, socGrid - (loadDraw - solarForLoad));

      const exportDraw    = toGrid / dischargeEff;
      const gridForExport = Math.min(socGrid, exportDraw);
      socGrid  -= gridForExport;
      socSolar  = Math.max(0, socSolar - (exportDraw - gridForExport));
      gridExported = gridForExport * dischargeEff;
    }

    const delivered = interval.delivered + fromGrid - toLoad;
    const returned  = interval.returned  - fromSolar + toGrid;

    totalCharged     += (fromSolar + fromGrid) * chargeEff;
    totalGridCharged += fromGrid;
    totalDischarged  += toLoad;
    totalExported    += toGrid;

    // ── Kosten ──────────────────────────────────────────────────────────────
    // Dynamisch: afname kost EPEX + opslag, teruglevering levert de EPEX-prijs op.
    // Vast: de ingevulde afname- en terugleverprijs.
    const consumerPrice = dyn ? price + storageCost : price;
    const feedPrice     = dyn ? price : feedInPrice;
    const costRef = interval.delivered * consumerPrice - interval.returned * feedPrice;
    // Energiebelasting wordt alleen verrekend over stroom die de batterij eerst uit
    // het net heeft geladen en nu weer teruglevert.
    const refund  = gridExported * refundRate;
    const costBat = delivered * consumerPrice - returned * feedPrice - refund;

    totalCostRef   += costRef;
    totalCostBat   += costBat;
    totalRefund    += refund;
    totalRefundKwh += gridExported;

    const monthKey = formatMonthKey(interval.timestamp);
    if (!monthly[monthKey]) {
      monthly[monthKey] = {
        savings: 0, deliveredRef: 0, returnedRef: 0,
        deliveredBat: 0, returnedBat: 0, label: formatMonthLabel(interval.timestamp),
      };
    }
    const m = monthly[monthKey];
    m.savings      += costRef - costBat;
    m.deliveredRef += interval.delivered;
    m.returnedRef  += interval.returned;
    m.deliveredBat += delivered;
    m.returnedBat  += returned;

    if (storedIntervals.length < MAX_STORED) {
      storedIntervals.push({
        ts:        interval.timestamp,
        soc:       +soc.toFixed(4),
        delivered: +delivered.toFixed(4),
        returned:  +returned.toFixed(4),
        savings:   +(costRef - costBat).toFixed(4),
        price:     +price.toFixed(4),
      });
    }
  }

  // ── Resultaten ────────────────────────────────────────────────────────────
  const daysCovered = Math.max(1,
    (data[data.length - 1].timestamp - data[0].timestamp) / 86400000);
  const annualizeFactor = 365 / daysCovered;

  const totalSavings  = totalCostRef - totalCostBat;
  const annualSavings = totalSavings * annualizeFactor;
  const paybackYears  = annualSavings > 0 ? investment / annualSavings : Infinity;
  const roiPercent    = annualSavings > 0
    ? ((annualSavings * lifetimeYears - investment) / investment * 100) : -100;

  const totalDeliveredRef = Object.values(monthly).reduce((s, m) => s + m.deliveredRef, 0);
  const selfSufficiency   = totalDeliveredRef > 0 ? (totalDischarged / totalDeliveredRef * 100) : 0;
  const dailyThroughput   = (totalDischarged + totalExported) / daysCovered;
  const utilizationPct    = capacity > 0 ? (dailyThroughput / capacity * 100) : 0;

  const monthlyArr = Object.entries(monthly)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, val]) => ({ ...val, key }));

  return {
    monthly: monthlyArr,
    intervals: storedIntervals,
    totals: {
      savings: totalSavings,
      annualSavings,
      paybackYears,
      roiPercent,
      selfSufficiency,
      utilizationPct,
      daysCovered,
      totalCharged,
      totalDischarged,
      totalGridCharged,
      totalExported,
      totalRefund,
      totalRefundKwh,
      costWithout: totalCostRef,
      costWith: totalCostBat,
      annualizeFactor,
      finalSoc: soc,
      deliveredRef: totalDeliveredRef,
      deliveredBat: monthlyArr.reduce((s, m) => s + m.deliveredBat, 0),
      returnedRef:  monthlyArr.reduce((s, m) => s + m.returnedRef, 0),
      returnedBat:  monthlyArr.reduce((s, m) => s + m.returnedBat, 0),
    },
    params,
  };
}

// ── Kosten-optimale planning voor dynamisch tarief ────────────────────────────

/**
 * Rekent van achter naar voren uit wat een bepaalde laadtoestand op elk moment
 * nog aan toekomstige kosten betekent (dynamisch programmeren, met lineaire
 * interpolatie tussen de roosterpunten van de laadtoestand).
 *
 * Geeft { next(t, soc) } terug: de beste laadtoestand ná kwartier t.
 *
 * opts.exportBonus: per kwartier het bedrag dat in de PLANNING bij de EPEX-prijs
 * wordt geteld voor stroom die de batterij aan het net levert (verwachte
 * verrekende energiebelasting min de minimale marge); null als de batterij niet
 * mag terugleveren. De echte kosten worden in simulateBattery berekend.
 */
function buildDynamicPlanner(data, prices, opts) {
  const { capacity, chargeEff, dischargeEff, maxRate, storageCost, allowExport, exportBonus } = opts;
  const n = data.length;
  const N = DYN_SOC_STEPS;
  const G = N + 1;
  const h = capacity / N;
  const maxUp   = maxRate * chargeEff;      // max stijging laadtoestand per kwartier
  const maxDown = maxRate / dischargeEff;   // max daling laadtoestand per kwartier

  // value[t*G + i] = minimale kosten vanaf kwartier t bij laadtoestand i*h
  const value = new Float64Array((n + 1) * G);

  function valueAt(base, soc) {
    let x = soc / h;
    if (x <= 0) return value[base];
    if (x >= N) return value[base + N];
    const i0 = Math.floor(x);
    const f  = x - i0;
    return value[base + i0] * (1 - f) + value[base + i0 + 1] * f;
  }

  /** Beste volgende laadtoestand voor kwartier t vanaf soc; zet ook best.cost. */
  const best = { soc: 0, cost: 0 };
  function solve(t, soc) {
    const d    = data[t].delivered;
    const r    = data[t].returned;
    const buy  = prices[t] + storageCost;
    const sell = prices[t];
    const sellBat = sell + (exportBonus ? exportBonus[t] : 0);
    const base = (t + 1) * G;

    let lo = Math.max(0, soc - maxDown);
    if (!allowExport) lo = Math.max(lo, soc - d / dischargeEff);
    const hi = Math.min(capacity, soc + maxUp);

    let bestSoc = soc, bestCost = Infinity;
    const consider = next => {
      const delta = next - soc;
      let cost;
      if (delta >= 0) {
        const input     = delta / chargeEff;
        const fromSolar = input < r ? input : r;
        cost = (d + input - fromSolar) * buy - (r - fromSolar) * sell;
      } else {
        const output = -delta * dischargeEff;
        const toLoad = output < d ? output : d;
        cost = (d - toLoad) * buy - r * sell - (output - toLoad) * sellBat;
      }
      cost += valueAt(base, next);
      if (cost < bestCost - 1e-12) { bestCost = cost; bestSoc = next; }
    };
    const clamp = x => (x < lo ? lo : x > hi ? hi : x);

    consider(soc);                              // niets doen
    consider(clamp(soc - d / dischargeEff));    // eigen verbruik precies dekken
    consider(clamp(soc + r * chargeEff));       // surplus precies opslaan
    consider(lo);
    consider(hi);
    for (let j = Math.ceil(lo / h - 1e-9); j * h <= hi + 1e-9; j++) consider(clamp(j * h));

    best.soc  = bestSoc;
    best.cost = bestCost;
  }

  for (let t = n - 1; t >= 0; t--) {
    const row = t * G;
    for (let i = 0; i <= N; i++) {
      solve(t, i * h);
      value[row + i] = best.cost;
    }
  }

  return {
    next(t, soc) { solve(t, soc); return best.soc; },
  };
}

// ── Prijs-lookup ──────────────────────────────────────────────────────────────

function getPrice(tsMs, priceMap, fixedPrice) {
  if (!priceMap) return fixedPrice;
  if (priceMap.has(tsMs)) return priceMap.get(tsMs);
  const rounded = Math.floor(tsMs / 900000) * 900000;
  if (priceMap.has(rounded)) return priceMap.get(rounded);
  const hour = Math.floor(tsMs / 3600000) * 3600000;
  if (priceMap.has(hour)) return priceMap.get(hour);
  return fixedPrice;
}

// ── Formatters ────────────────────────────────────────────────────────────────

function formatMonthKey(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}
function formatMonthLabel(date) {
  return date.toLocaleDateString('nl-NL', { month: 'short', year: 'numeric' });
}
function formatDayKey(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}
