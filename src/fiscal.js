// Números a la española con punto de millares SIEMPRE (es-ES lo omite en 4 cifras)
const fmtEs = (n, max = 2, min = 0) => (n == null || Number.isNaN(n) ? "—" : Number(n).toLocaleString("es-ES", { minimumFractionDigits: min, maximumFractionDigits: max, useGrouping: "always" }));
// Cálculo fiscal (IRPF España) de las operaciones de la bitácora.
//
// Criterio de Hacienda que se aplica (consulta vinculante DGT V2172-21):
//  - Opción cerrada, vencida o rolada: el resultado es la prima cobrada menos la pagada
//    (menos gastos) y se imputa en la fecha en que la posición se cierra o vence.
//  - Opción ejercida o asignada con entrega de acciones: hay DOS operaciones.
//      · La opción tiene su propio resultado, imputado en la fecha de la asignación:
//          put vendida:   prima − (strike − valor de mercado) − gastos
//          call vendida:  prima − (valor de mercado − strike) − gastos
//          call comprada: (valor de mercado − strike) − prima − gastos
//          put comprada:  (strike − valor de mercado) − prima − gastos
//      · Las acciones entran (o salen) a su VALOR DE MERCADO de ese día, no al strike.
//  - Acciones: FIFO por valor, con las comisiones dentro del coste o del importe de venta.
//  - En euros con el cambio oficial del BCE. Por defecto (DGT V1615-25) el resultado se calcula en
//    la divisa original y se convierte al cambio de la fecha de la venta; opcionalmente, cada
//    importe al cambio de su propia fecha.
//  - Regla de los dos meses (art. 33.5 f LIRPF): una pérdida al vender acciones cotizadas no
//    se computa si se compraron acciones de la misma empresa en los dos meses anteriores o
//    posteriores. Se aplaza y se computa cuando se vendan las acciones que la bloquean.
//
// El módulo es puro (sin React ni Supabase) para poder comprobarlo fuera de la aplicación.

const EPS = 1e-6;

// ETC: títulos de deuda ligados a una materia prima. Su venta se trata como rendimiento del capital
// mobiliario (art. 25.2 LIRPF; criterio de la DGT V0267-25 para un ETC de petróleo), no como
// ganancia patrimonial. Decidido con Rafa el 2-ene-2027, a falta de que lo confirme su asesor.
export const ETC_TICKERS = new Set(["4GLD", "XAD6"]);

// Dividendos brutos e intereses a favor de cada año, en euros.
export function otherCapitalIncome(dividends, cashTx, rateFor) {
  const out = {};
  const add = (d, amount, cur) => {
    const r = !cur || cur === "EUR" ? 1 : rateFor(cur, d);
    if (r) out[d.slice(0, 4)] = (out[d.slice(0, 4)] || 0) + amount / r;
  };
  for (const d of dividends) add(d.date, d.amount, d.currency);
  for (const c of cashTx) if (/^Intereses/i.test(c.notes || "") && c.type !== "withdrawal") add(c.date, c.amount, c.currency);
  return out;
}

// Base del ahorro año a año. Ganancias patrimoniales (gp) y rendimientos del capital mobiliario (rcm)
// van en dos montones: el saldo negativo de gp compensa hasta el 25 % del rcm positivo del año. Lo que
// sobra pasa a los cuatro años siguientes, primero contra gp y después contra el rcm con ese mismo tope.
export function carryForward(rows) {
  const pending = [];
  return [...rows].sort((a, b) => a.year - b.year).map(({ year, gp, rcm }) => {
    for (const p of pending) if (year - p.from > 4) p.amount = 0;
    let g = gp, cap = Math.max(0, rcm) * 0.25, cross = 0, used = 0;
    if (g < 0) { cross = Math.min(-g, cap); g += cross; cap -= cross; }
    for (const p of pending) {
      const a = Math.min(Math.max(0, g), p.amount); g -= a; p.amount -= a;
      const b = Math.min(cap, p.amount); cap -= b; cross += b; p.amount -= b;
      used += a + b;
    }
    if (g < 0) pending.push({ from: year, amount: -g });
    const pendingAfter = pending.filter((p) => year - p.from < 4).reduce((s, p) => s + p.amount, 0);
    return { year, gp, rcm, cross, used, base: Math.max(0, g) + Math.max(0, rcm) - cross, pendingAfter: 0 - pendingAfter };
  });
}

// ---------- fechas y tipos de cambio ----------
export function addMonths(dateStr, months) {
  const d = new Date(dateStr + "T00:00:00Z");
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d.toISOString().slice(0, 10);
}

// rates: { "USD": { "2026-01-02": 1.0321, ... }, "GBP": {...} } — unidades de la divisa por 1 EUR (BCE).
// Devuelve una función (amount, currency, date) -> euros. Si la fecha no tiene cambio (fin de
// semana, festivo), usa el último publicado antes (hasta 10 días atrás).
export function makeToEur(rates) {
  const sortedDates = {};
  for (const cur of Object.keys(rates || {})) sortedDates[cur] = Object.keys(rates[cur]).sort();
  const missing = new Set();
  function rateFor(cur, date) {
    const table = rates?.[cur];
    if (!table) return null;
    if (table[date] != null) return table[date];
    const dates = sortedDates[cur];
    // búsqueda binaria del último <= date
    let lo = 0, hi = dates.length - 1, best = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (dates[mid] <= date) { best = mid; lo = mid + 1; } else hi = mid - 1;
    }
    if (best < 0) return null;
    const gapDays = (new Date(date) - new Date(dates[best])) / 86400000;
    if (gapDays > 10) return null;
    return table[dates[best]];
  }
  const toEur = (amount, currency, date) => {
    if (!amount) return 0;
    if (!currency || currency === "EUR") return amount;
    const r = rateFor(currency, date);
    if (r == null) { missing.add(`${currency} ${date}`); return amount; }
    return amount / r;
  };
  toEur.missing = missing;
  toEur.rateFor = rateFor;
  return toEur;
}

// ---------- asignaciones: qué trade de acciones corresponde a cada opción asignada ----------
function assignedLegAction(leg) {
  if (leg.action === "sell" && leg.optionType === "put") return "buy";
  if (leg.action === "sell" && leg.optionType === "call") return "sell";
  if (leg.action === "buy" && leg.optionType === "call") return "buy";
  return "sell"; // put comprada ejercida
}

function daysBetween(a, b) { return Math.abs(new Date(a) - new Date(b)) / 86400000; }

// Empareja cada pata asignada con su trade de acciones (mismo ticker, precio = strike,
// acciones = contratos × 100, compra/venta según el tipo, fecha a ±5 días del cierre).
export function matchAssignments(trades) {
  const stocks = trades.filter((t) => t.type === "stock");
  const used = new Set();
  const out = []; // { option, legIndex, stock }
  const opts = trades
    .filter((t) => t.type === "option" && t.status === "assigned")
    .sort((a, b) => (a.closeDate || a.date).localeCompare(b.closeDate || b.date));
  for (const o of opts) {
    (o.legs || []).forEach((leg, i) => {
      if (leg.closePrice != null && leg.closePrice > 0) return; // pata cerrada a precio: no hay entrega
      const shares = o.qty * 100;
      const act = assignedLegAction(leg);
      const when = o.closeDate || o.expiration || o.date;
      let best = null, bestGap = 99;
      for (const s of stocks) {
        if (used.has(s.id) || s.ticker !== o.ticker || s.action !== act) continue;
        if (Math.abs(s.price - leg.strike) > 0.011 || Math.abs(s.qty - shares) > EPS) continue;
        const gap = daysBetween(s.date, when);
        if (gap <= 5 && gap < bestGap) { best = s; bestGap = gap; }
      }
      if (best) { used.add(best.id); out.push({ option: o, legIndex: i, stock: best }); }
    });
  }
  return out;
}

// ---------- motor principal ----------
// trades: formato de la aplicación (type, ticker, date, qty, price, action, legs, status,
//         closeDate, commission, closeCommission, currency, id, assignMv)
// opts.rates: tipos del BCE (ver makeToEur)
// opts.prices: { ticker: precio actual } para calcular lo que se liberaría vendiendo hoy
// opts.today: "YYYY-MM-DD"
export function computeFiscal(trades, opts = {}) {
  const toEur = makeToEur(opts.rates || {});
  const today = opts.today || new Date().toISOString().slice(0, 10);
  const events = [];   // resultados computables: { date, year, kind, ticker, desc, eur, ... }
  const warnings = [];
  const pushEvent = (e) => { e.year = Number(e.date.slice(0, 4)); e.rcm = !e.kind.startsWith("opcion") && ETC_TICKERS.has(e.ticker); events.push(e); };

  // 1) Asignaciones con entrega: resultado de la opción y valor fiscal de las acciones
  const matches = matchAssignments(trades);
  const fiscalPriceByStockId = {};  // id del trade de acciones -> precio fiscal (valor de mercado)
  const assignedLegKeys = new Set();
  for (const m of matches) {
    const { option: o, legIndex, stock: s } = m;
    const leg = o.legs[legIndex];
    assignedLegKeys.add(`${o.id}:${legIndex}`);
    const mv = o.assignMv != null && !Number.isNaN(Number(o.assignMv)) ? Number(o.assignMv) : null;
    const shares = o.qty * 100;
    const premium = leg.price * shares; // por la pata asignada
    const legCount = (o.legs || []).length;
    // comisiones de apertura: se reparten entre las patas; la de cierre va con las patas cerradas
    const openComm = (o.commission || 0) / legCount;
    if (mv == null || opts.method === "ajuste") {
      // Criterio alternativo (o sin valor de mercado): la prima ajusta el coste o el precio de venta
      // de las acciones y la opción no tiene resultado propio.
      if (mv == null) {
        // Sin valor de mercado no se puede aplicar la V2172-21: se avisa.
        warnings.push({ type: "sin_valor_mercado", optionId: o.id, ticker: o.ticker, date: s.date, strike: leg.strike, text: `${o.ticker} ${s.date}: falta el precio de mercado del día de la asignación (strike ${fmtEs(leg.strike, 4)}).` });
      }
      const adj = leg.action === "sell" ? (assignedLegAction(leg) === "buy" ? -leg.price : leg.price) : (assignedLegAction(leg) === "buy" ? leg.price : -leg.price);
      // la comisión de la opción también se integra en las acciones
      const commShare = shares > 0 ? openComm / shares : 0;
      fiscalPriceByStockId[s.id] = leg.strike + adj + (assignedLegAction(leg) === "buy" ? commShare : -commShare);
      continue;
    }
    let result;
    const K = leg.strike;
    // Comprobación: una put solo se asigna con el precio por debajo del strike y una call por
    // encima. Si no cuadra (más de un 3 %), el precio de mercado guardado es sospechoso (por
    // ejemplo, una serie ajustada por una escisión).
    const otmPct = leg.optionType === "put" ? (mv - K) / K : (K - mv) / K;
    if (otmPct > 0.03) warnings.push({ type: "valor_mercado_incoherente", optionId: o.id, ticker: o.ticker, date: s.date, strike: K, text: `${o.ticker} ${s.date}: el precio de mercado guardado (${fmtEs(mv)}) no cuadra con una asignación de ${leg.optionType} ${fmtEs(K, 4)}; revísalo.` });
    // La diferencia entre strike y mercado se cuenta también si el cierre quedó al otro lado del
    // strike (ejercicio manual después del cierre): así las acciones y la opción suman lo cobrado.
    if (leg.action === "sell" && leg.optionType === "put") result = (leg.price - (K - mv)) * shares;
    else if (leg.action === "sell" && leg.optionType === "call") result = (leg.price - (mv - K)) * shares;
    else if (leg.action === "buy" && leg.optionType === "call") result = ((mv - K) - leg.price) * shares;
    else result = ((K - mv) - leg.price) * shares;
    // prima en euros al cambio de la apertura; el valor intrínseco, al de la asignación
    const premiumEur = toEur(leg.action === "sell" ? premium : -premium, o.currency, o.date);
    const intrinsic = result - (leg.action === "sell" ? premium : -premium);
    const eur = premiumEur + toEur(intrinsic, o.currency, s.date) - toEur(openComm, o.currency, o.date);
    pushEvent({ date: s.date, kind: "opcion_asignada", ticker: o.ticker, optionId: o.id,
      desc: `${leg.action === "sell" ? "Venta" : "Compra"} ${leg.optionType} ${fmtEs(K, 4)} asignada · mercado ${fmtEs(mv)}`,
      native: result - openComm, currency: o.currency, eur,
      openDate: o.date, qty: o.qty, strike: K, marketValue: mv, commNative: openComm,
      inNative: leg.action === "sell" ? premium : intrinsic, outNative: leg.action === "sell" ? -intrinsic : premium });
    fiscalPriceByStockId[s.id] = mv;
  }

  // 2) Opciones cerradas, vencidas o roladas (y patas cerradas de spreads asignados)
  for (const o of trades) {
    if (o.type !== "option") continue;
    if (!["closed", "rolled", "assigned"].includes(o.status)) continue;
    const legs = o.legs || [];
    const closeDate = o.closeDate || o.expiration || o.date;
    let nativeTotal = 0, eurTotal = 0, nLegs = 0, inNative = 0, outNative = 0;
    legs.forEach((leg, i) => {
      if (assignedLegKeys.has(`${o.id}:${i}`)) return;
      if (o.status === "assigned" && !(leg.closePrice > 0) && legs.length === 1) {
        warnings.push({ type: "asignada_sin_acciones", optionId: o.id, ticker: o.ticker, date: closeDate, text: `${o.ticker} ${closeDate}: opción asignada sin trade de acciones emparejado; se toma como vencida.` });
      }
      const cp = leg.closePrice || 0;
      const shares = o.qty * 100;
      const sign = leg.action === "sell" ? 1 : -1;
      const openFlow = sign * leg.price * shares;      // + cobrado / − pagado al abrir
      const closeFlow = -sign * cp * shares;           // − pagado / + cobrado al cerrar
      nativeTotal += openFlow + closeFlow;
      for (const f of [openFlow, closeFlow]) if (f > 0) inNative += f; else outNative -= f;
      eurTotal += toEur(openFlow, o.currency, o.date) + toEur(closeFlow, o.currency, closeDate);
      nLegs++;
    });
    if (nLegs === 0) continue;
    const share = nLegs / legs.length; // parte de las comisiones que va con estas patas
    const comm = (o.commission || 0) * share;
    const closeComm = o.status === "assigned" ? (o.closeCommission || 0) : (o.closeCommission || 0);
    nativeTotal -= comm + closeComm;
    eurTotal -= toEur(comm, o.currency, o.date) + toEur(closeComm, o.currency, closeDate);
    pushEvent({ date: closeDate, kind: o.status === "rolled" ? "opcion_rolada" : "opcion_cerrada", ticker: o.ticker, optionId: o.id,
      desc: legs.map((l) => `${l.action === "sell" ? "V" : "C"} ${l.optionType} ${fmtEs(l.strike, 4)}`).join(" / "),
      native: nativeTotal, currency: o.currency, eur: eurTotal,
      openDate: o.date, qty: o.qty, commNative: comm + closeComm, inNative, outNative });
  }

  // 3) Acciones: FIFO con valores fiscales en euros
  const stockTrades = trades.filter((t) => t.type === "stock").sort((a, b) => a.date.localeCompare(b.date) || (a.action === "buy" ? -1 : 1));
  const book = {};        // ticker -> { lots: [...], shorts: [...] }
  const lotsAll = [];     // todos los lotes (para la regla de los dos meses)
  const sales = [];       // ventas con su resultado
  for (const t of stockTrades) {
    const tk = t.ticker;
    if (!book[tk]) book[tk] = { lots: [], shorts: [] };
    const b = book[tk];
    const px = fiscalPriceByStockId[t.id] != null ? fiscalPriceByStockId[t.id] : t.price;
    if (t.action === "buy") {
      let qty = t.qty;
      const commPerShare = t.qty > 0 ? (t.commission || 0) / t.qty : 0;
      // recompra de cortos (FIFO)
      while (qty > EPS && b.shorts.length) {
        const sh = b.shorts[0];
        const take = Math.min(sh.qty, qty);
        const costEur = toEur((px + commPerShare) * take, t.currency, t.date);
        const eur = sh.eurPerShare * take - costEur;
        sales.push({ id: t.id, date: t.date, ticker: tk, qty: take, eur, native: (sh.price - px - commPerShare) * take - sh.commPerShare * take, currency: t.currency, consumed: [], short: true,
          proceedsNative: (sh.price - sh.commPerShare) * take, costNative: (px + commPerShare) * take, shortDate: sh.date });
        sh.qty -= take; qty -= take;
        if (sh.qty <= EPS) b.shorts.shift();
      }
      if (qty > EPS) {
        const lot = { id: t.id, ticker: tk, date: t.date, qty0: qty, qty, currency: t.currency,
          pxNative: px + commPerShare, eurPerShare: toEur((px + commPerShare), t.currency, t.date),
          strikeNative: t.price, deferred: 0, capacity: qty };
        b.lots.push(lot); lotsAll.push(lot);
      }
    } else {
      let qty = t.qty;
      const commPerShare = t.qty > 0 ? (t.commission || 0) / t.qty : 0;
      const proceedsPerShareNative = px - commPerShare;
      const proceedsPerShareEur = toEur(proceedsPerShareNative, t.currency, t.date);
      const consumed = [];
      let costEur = 0, costNative = 0, released = 0;
      while (qty > EPS && b.lots.length) {
        const lot = b.lots[0];
        const take = Math.min(lot.qty, qty);
        costEur += lot.eurPerShare * take;
        costNative += lot.pxNative * take;
        consumed.push({ lot, qty: take });
        lot.qty -= take; qty -= take;
        if (lot.qty <= EPS) b.lots.shift();
      }
      const soldQty = t.qty - qty;
      if (soldQty > EPS) {
        sales.push({ id: t.id, date: t.date, ticker: tk, qty: soldQty, eur: proceedsPerShareEur * soldQty - costEur,
          native: proceedsPerShareNative * soldQty - costNative, currency: t.currency, consumed,
          proceedsNative: proceedsPerShareNative * soldQty, costNative, lots: consumed.map((c) => ({ date: c.lot.date, qty: c.qty, price: c.lot.pxNative })) });
      }
      if (qty > EPS) b.shorts.push({ date: t.date, qty, price: px, commPerShare, eurPerShare: proceedsPerShareEur });
    }
  }

  // Con el criterio de la transmisión, el resultado en euros de cada venta se fija ya aquí, para que
  // las pérdidas aplazadas (y su liberación) lleven el cambio del día en que se vendió.
  const byTransmission = (opts.fx || "transmision") === "transmision";
  if (byTransmission) for (const s of sales) s.eur = toEur(s.native, s.currency, s.date);

  // 4) Regla de los dos meses
  // Para cada venta con pérdida (por orden de fecha) se buscan acciones de la misma empresa
  // compradas entre dos meses antes y dos meses después que (a) no sean las vendidas en esa
  // operación y (b) sigan en cartera después de la venta (las de antes) o se compren después.
  // Cada acción solo puede bloquear una vez (capacity).
  const qtyAfterSale = {}; // `${saleId}:${lotId}` -> acciones del lote que quedaban tras la venta
  // reconstruye lo que quedaba de cada lote justo después de cada venta
  {
    const remaining = {}; // lotId -> qty
    const salesByDate = [...sales].sort((a, b) => a.date.localeCompare(b.date));
    const lotsByDate = [...lotsAll].sort((a, b) => a.date.localeCompare(b.date));
    let li = 0;
    for (const s of salesByDate) {
      while (li < lotsByDate.length && lotsByDate[li].date <= s.date) { remaining[lotsByDate[li].id] = lotsByDate[li].qty0; li++; }
      for (const c of s.consumed) remaining[c.lot.id] -= c.qty;
      for (const id of Object.keys(remaining)) qtyAfterSale[`${s.id}:${id}`] = remaining[id];
      s._remainingSnapshot = { ...remaining };
    }
  }
  const lotById = Object.fromEntries(lotsAll.map((l) => [l.id, l]));
  const deferrals = [];
  for (const s of [...sales].sort((a, b) => a.date.localeCompare(b.date))) {
    if (s.short || s.eur >= -EPS) continue;
    const from = addMonths(s.date, -2), to = addMonths(s.date, 2);
    let need = s.qty;
    const blockers = [];
    const candidates = lotsAll
      .filter((l) => l.ticker === s.ticker && l.date >= from && l.date <= to && l.capacity > EPS)
      .sort((a, b) => a.date.localeCompare(b.date));
    for (const l of candidates) {
      if (need <= EPS) break;
      let avail;
      if (l.date <= s.date) {
        const left = s._remainingSnapshot?.[l.id] ?? 0; // lo que seguía en cartera tras la venta
        avail = Math.min(left, l.capacity);
      } else {
        avail = l.capacity;
      }
      if (avail <= EPS) continue;
      const take = Math.min(avail, need);
      blockers.push({ lot: l, qty: take });
      l.capacity -= take; need -= take;
    }
    const blockedQty = s.qty - need;
    if (blockedQty <= EPS) continue;
    const deferredEur = s.eur * (blockedQty / s.qty);
    const deferredNative = s.native * (blockedQty / s.qty);
    s.deferredEur = deferredEur;
    s.deferredNative = deferredNative;
    for (const bl of blockers) {
      const part = deferredEur * (bl.qty / blockedQty);
      const partNative = deferredNative * (bl.qty / blockedQty);
      bl.lot.deferredBlocks = bl.lot.deferredBlocks || [];
      bl.lot.deferredBlocks.push({ saleId: s.id, saleDate: s.date, qty: bl.qty, eur: part, native: partNative, releasedQty: 0 });
    }
    deferrals.push({ saleId: s.id, date: s.date, ticker: s.ticker, qty: s.qty, blockedQty, eur: deferredEur, native: deferredNative, currency: s.currency,
      blockers: blockers.map((b) => ({ lotId: b.lot.id, date: b.lot.date, qty: b.qty })) });
  }
  // Liberación: cuando se venden acciones de un lote que bloquea, se libera la parte proporcional.
  // Las acciones de un lote se venden por FIFO; se asume que las primeras vendidas son las que
  // bloquean (la norma habla de los valores que «permanezcan» en el patrimonio).
  const releases = [];
  for (const s of [...sales].sort((a, b) => a.date.localeCompare(b.date))) {
    for (const c of s.consumed) {
      const blocks = c.lot.deferredBlocks || [];
      let qtyLeft = c.qty;
      for (const blk of blocks) {
        if (qtyLeft <= EPS) break;
        if (blk.saleDate > s.date || blk.saleId === s.id) continue; // solo pérdidas ya aplazadas
        const pending = blk.qty - blk.releasedQty;
        if (pending <= EPS) continue;
        const take = Math.min(pending, qtyLeft);
        blk.releasedQty += take; qtyLeft -= take;
        releases.push({ date: s.date, ticker: s.ticker, fromSaleDate: blk.saleDate, qty: take, eur: blk.eur * (take / blk.qty), native: blk.native * (take / blk.qty), currency: s.currency });
      }
    }
  }
  for (const s of sales) {
    const computable = s.eur - (s.deferredEur || 0);
    pushEvent({ date: s.date, kind: s.short ? "corto" : "venta_acciones", ticker: s.ticker, saleId: s.id,
      desc: `${fmtEs(s.qty, 4)} acc.${s.deferredEur ? ` · aplazada ${fmtEs(s.deferredEur, 2, 2)} €` : ""}`,
      native: s.native - (s.deferredNative || 0), currency: s.currency, eur: computable, grossEur: s.eur, deferredEur: s.deferredEur || 0,
      qty: s.qty, grossNative: s.native, proceedsNative: s.proceedsNative, costNative: s.costNative, lots: s.lots || [], shortDate: s.shortDate });
  }
  for (const r of releases) {
    pushEvent({ date: r.date, kind: "perdida_liberada", ticker: r.ticker, desc: `Pérdida aplazada de la venta del ${r.fromSaleDate}`, native: r.native, currency: r.currency, eur: r.eur, fromSaleDate: r.fromSaleDate, qty: r.qty });
  }

  // Conversión a euros. Dos criterios:
  //  - "transmision" (por defecto; DGT V1615-25): el resultado se calcula en la divisa original y
  //    se pasa a euros con el cambio de la fecha de la venta, cierre o asignación.
  //  - "fechas": cada importe se convierte con el cambio de su propia fecha (la compra al de la
  //    compra, la venta al de la venta), de modo que la variación del dólar entra en el resultado.
  // Las ventas ya se han convertido antes del paso 4; aquí quedan las opciones.
  if (byTransmission) for (const e of events) if (e.kind.startsWith("opcion")) e.eur = toEur(e.native, e.currency, e.date);

  // 5) Resumen por año
  const years = {};
  for (const e of events) {
    const y = (years[e.year] ||= { year: e.year, gains: 0, losses: 0, net: 0, etc: 0, byKind: {} });
    if (e.rcm) { y.etc += e.eur; continue; } // no es ganancia patrimonial
    if (e.eur >= 0) y.gains += e.eur; else y.losses += e.eur;
    y.net += e.eur;
    y.byKind[e.kind] = (y.byKind[e.kind] || 0) + e.eur;
  }

  // 6) Pérdidas aún aplazadas y posiciones abiertas con su valor fiscal
  const pendingDeferred = [];
  for (const l of lotsAll) for (const blk of l.deferredBlocks || []) {
    const pendingQty = blk.qty - blk.releasedQty;
    if (pendingQty > EPS) {
      const native = blk.native * (pendingQty / blk.qty);
      const eurAmt = (opts.fx || "transmision") === "transmision" ? toEur(native, l.currency, blk.saleDate) : blk.eur * (pendingQty / blk.qty);
      pendingDeferred.push({ ticker: l.ticker, saleDate: blk.saleDate, blockerDate: l.date, qty: pendingQty, eur: eurAmt, native, currency: l.currency });
    }
  }
  const prices = opts.prices || {};
  const openLots = [];
  for (const tk of Object.keys(book)) for (const l of book[tk].lots) {
    if (l.qty <= EPS) continue;
    const p = prices[tk];
    const valueEur = p != null ? toEur(p * l.qty, l.currency, today) : null;
    // con el criterio de la transmisión, el coste se pasa a euros al cambio de hoy
    const costEur = (opts.fx || "transmision") === "transmision" ? toEur(l.pxNative * l.qty, l.currency, today) : l.eurPerShare * l.qty;
    const recentBuy = l.date > addMonths(today, -2);
    openLots.push({ ticker: tk, date: l.date, qty: l.qty, currency: l.currency, costNativePerShare: l.pxNative, strikeNative: l.strikeNative,
      costEur, valueEur, unrealizedEur: valueEur != null ? valueEur - costEur : null, recentBuy,
      pendingDeferredEur: pendingDeferred.filter((d) => d.ticker === tk && d.blockerDate === l.date).reduce((s, d) => s + d.eur, 0) });
  }
  // por empresa: lo que liberarías vendiéndolo todo hoy
  const byTicker = {};
  for (const l of openLots) {
    const b = (byTicker[l.ticker] ||= { ticker: l.ticker, qty: 0, costEur: 0, valueEur: 0, unrealizedEur: 0, pendingDeferredEur: 0, recentBuy: false, currency: l.currency, hasPrice: true });
    b.qty += l.qty; b.costEur += l.costEur;
    if (l.valueEur == null) b.hasPrice = false; else { b.valueEur += l.valueEur; b.unrealizedEur += l.unrealizedEur; }
    b.recentBuy = b.recentBuy || l.recentBuy;
  }
  for (const d of pendingDeferred) if (byTicker[d.ticker]) byTicker[d.ticker].pendingDeferredEur += d.eur;
  const sellAllToday = Object.values(byTicker).map((b) => ({ ...b, ifSoldEur: b.hasPrice ? b.unrealizedEur + b.pendingDeferredEur : null }));

  if (toEur.missing.size) warnings.push({ type: "sin_cambio", text: `Faltan tipos de cambio para ${toEur.missing.size} fecha(s); se usó el importe sin convertir.`, dates: [...toEur.missing].slice(0, 20) });

  events.sort((a, b) => a.date.localeCompare(b.date));
  return { rateFor: toEur.rateFor, events, years, deferrals, releases, pendingDeferred, openLots, sellAllToday, warnings, matches };
}
