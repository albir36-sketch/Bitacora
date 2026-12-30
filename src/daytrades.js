// Day trading: operaciones abiertas y cerradas el mismo día, sacadas de las ejecuciones de un informe de IBKR.
// Las horas de los informes de IBKR vienen en hora de Nueva York.
const CANON = { SPXW: "SPX", NDXP: "NDX", RUTW: "RUT" };
const INDEX = ["XSP", "SPX", "SPXW", "NDX", "NDXP", "RUT", "RUTW", "VIX"];

export function nyToDate(date, time) {
  const guess = new Date(`${date}T${time}Z`);
  const part = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
    .formatToParts(guess).reduce((o, p) => ({ ...o, [p.type]: p.value }), {});
  const asNy = Date.UTC(part.year, part.month - 1, part.day, part.hour, part.minute, part.second);
  return new Date(guess.getTime() + (guess.getTime() - asNy));
}

function strategyName(legs, openCash) {
  if (legs[0].stock) return legs[0].qty > 0 ? "Acciones (largo)" : "Acciones (corto)";
  const types = new Set(legs.map((l) => l.optionType));
  const exps = new Set(legs.map((l) => l.expiration));
  const credit = openCash > 0;
  const side = credit ? "crédito" : "débito";
  if (legs.length === 1) return `${legs[0].qty > 0 ? "Compra" : "Venta"} de ${legs[0].optionType}`;
  if (legs.length === 2) {
    const opposite = legs[0].qty * legs[1].qty < 0;
    if (types.size === 1 && opposite) {
      if (exps.size === 1) return `Vertical ${legs[0].optionType} de ${side}`;
      return legs[0].strike === legs[1].strike ? "Calendario" : "Diagonal";
    }
    if (types.size === 2 && !opposite) return legs[0].strike === legs[1].strike ? "Straddle" : "Strangle";
  }
  if (legs.length === 3 && types.size === 1 && exps.size === 1) return `Mariposa ${legs[0].optionType}`;
  if (legs.length === 4) {
    if (exps.size === 2) return "Doble calendario / diagonal";
    const puts = legs.filter((l) => l.optionType === "put").length;
    const shorts = legs.filter((l) => l.qty < 0);
    if (puts === 2 && shorts.length === 2) return shorts[0].strike === shorts[1].strike ? "Iron butterfly" : "Iron condor";
  }
  return "Combinación";
}

// capital arriesgado al entrar (null si no está limitado)
function riskOf(legs, openCash, contracts) {
  if (legs[0].stock) return Math.abs(openCash);
  if (openCash < 0 && !(legs.length === 1 && legs[0].qty < 0)) return -openCash;
  if (new Set(legs.map((l) => l.expiration)).size !== 1) return null;
  let width = 0;
  for (const type of ["put", "call"]) {
    const ls = legs.filter((l) => l.optionType === type);
    if (!ls.length) continue;
    if (ls.reduce((s, l) => s + l.qty, 0) !== 0) return null;
    const ks = ls.map((l) => l.strike);
    width = Math.max(width, Math.max(...ks) - Math.min(...ks));
  }
  const risk = width * 100 * contracts - openCash;
  return width > 0 && risk > 0 ? risk : null;
}

const gcd = (a, b) => (b ? gcd(b, a % b) : a);

export function buildDayTrades({ options = [], stocks = [], cashSettlements = [] }) {
  const ck = (f) => `${f.ticker}|${f.expiration}|${f.strike}|${f.optionType}`;
  const settle = new Map();
  cashSettlements.forEach((c) => { const k = `${c.date}|${ck(c)}`; settle.set(k, (settle.get(k) || 0) + c.amount); });
  const settleQty = new Map();
  options.forEach((f) => { if (f.codes.includes("A") || f.codes.includes("Ex")) { const k = `${f.date}|${ck(f)}`; settleQty.set(k, (settleQty.get(k) || 0) + Math.abs(f.qty)); } });

  const fills = [
    ...options.map((f) => ({ ...f, mult: 100, under: CANON[f.ticker] || f.ticker, key: ck(f) })),
    ...stocks.filter((s) => s.time).map((s, i) => ({ ...s, seq: 1e6 + i, stock: true, mult: 1, under: s.ticker, key: `ACC|${s.ticker}`, qty: s.action === "buy" ? s.qty : -s.qty })),
  ].map((f) => ({ ...f, ts: `${f.date} ${f.time}` })).sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : a.seq - b.seq));

  const ops = [];
  const lots = new Map(); // contrato -> lotes abiertos
  const lastOp = new Map(); // subyacente|tipo -> última operación abierta
  for (const f of fills) {
    const list = lots.get(f.key) || [];
    lots.set(f.key, list);
    let left = f.qty;
    const assigned = f.codes?.includes("A") || f.codes?.includes("Ex");
    const expired = f.codes?.includes("Ep");
    let price = f.price;
    let exit = expired ? "vencimiento" : "cierre";
    if (assigned) {
      const k = `${f.date}|${ck(f)}`;
      if (INDEX.includes(f.ticker) && settle.has(k)) { price = Math.abs(settle.get(k)) / (100 * settleQty.get(k)); exit = "liquidación"; } else exit = "asignación";
    }
    // 1) cerrar lo que haya en sentido contrario (FIFO)
    for (const lot of list) {
      if (Math.abs(left) < 1e-9) break;
      if (lot.left === 0 || Math.sign(lot.left) === Math.sign(left)) continue;
      const q = Math.min(Math.abs(lot.left), Math.abs(left)) * Math.sign(left);
      const op = lot.op;
      op.closeCash += -q * price * f.mult;
      op.commissions += (f.commission || 0) * Math.abs(q / f.qty);
      lot.left += q;
      left -= q;
      op.open -= Math.abs(q);
      if (f.ts > op.closeTs) { op.closeTs = f.ts; op.closeDate = f.date; op.closeTime = f.time; }
      if (exit !== "cierre") op.exit = exit;
    }
    // 2) lo que sobra abre (salvo que sea un cierre de algo anterior a este informe)
    const isClose = f.codes ? !f.codes.includes("O") : false;
    if (Math.abs(left) < 1e-9 || isClose) continue;
    const gkey = `${f.under}|${f.stock ? "S" : "O"}`;
    let op = lastOp.get(gkey);
    const openedAt = nyToDate(f.date, f.time);
    // patas o ejecuciones parciales de la misma entrada (hasta 60 s)
    if (!op || op.open === 0 || openedAt - op.openedAt > 60000) {
      op = { under: f.under, stock: !!f.stock, currency: f.currency || "USD", date: f.date, time: f.time, openedAt, legs: new Map(), openCash: 0, closeCash: 0, commissions: 0, open: 0, closeTs: "", closeDate: null, exit: "cierre" };
      ops.push(op);
      lastOp.set(gkey, op);
    }
    const leg = op.legs.get(f.key) || { stock: f.stock, strike: f.strike, expiration: f.expiration, optionType: f.optionType, qty: 0, cash: 0 };
    leg.qty += left;
    leg.cash += -left * f.price * f.mult;
    op.legs.set(f.key, leg);
    op.openCash += -left * f.price * f.mult;
    op.commissions += (f.commission || 0) * Math.abs(left / f.qty);
    op.open += Math.abs(left);
    list.push({ op, left });
  }

  const num = (v) => Math.round(v * 100) / 100;
  return ops.filter((o) => o.open < 1e-9 && o.closeDate === o.date).map((o) => {
    const legs = [...o.legs.values()].filter((l) => l.qty !== 0).sort((a, b) => (a.optionType === b.optionType ? b.strike - a.strike : a.optionType === "call" ? -1 : 1));
    if (!legs.length) return null;
    const contracts = legs.map((l) => Math.abs(l.qty)).reduce(gcd);
    const gross = o.openCash + o.closeCash;
    const commissions = Math.abs(o.commissions);
    const risk = riskOf(legs, o.openCash, contracts);
    const openAt = o.openedAt.toISOString();
    const legsText = legs.map((l) => (l.stock ? `${l.qty > 0 ? "C" : "V"} ${Math.abs(l.qty)} acc.` : `${l.qty > 0 ? "C" : "V"}${Math.abs(l.qty)} ${l.strike}${l.optionType === "call" ? "C" : "P"} ${l.expiration.slice(8)}/${l.expiration.slice(5, 7)}`)).join(" · ");
    const exps = legs.map((l) => l.expiration).filter(Boolean).sort();
    return {
      key: `${openAt}|${o.under}|${legsText}`, date: o.date, open_at: openAt, close_at: nyToDate(o.closeDate, o.closeTime).toISOString(),
      underlying: o.under, strategy: strategyName(legs, o.openCash), legs: legsText, contracts, currency: o.currency,
      entry_cash: num(o.openCash), gross: num(gross), commissions: num(commissions), pnl: num(gross - commissions), risk: risk == null ? null : num(risk),
      dte: exps.length ? Math.round((new Date(exps[0]) - new Date(o.date)) / 86400000) : null, exit_type: o.exit,
    };
  }).filter(Boolean);
}
