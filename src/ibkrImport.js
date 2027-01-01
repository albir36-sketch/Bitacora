// ============================================================================
// IMPORTADOR DE INFORME DE ACTIVIDAD DE INTERACTIVE BROKERS (CSV)
// ============================================================================
// El "Informe de actividad" de IBKR es un único CSV con muchas secciones seguidas: cada línea
// empieza por el nombre de la sección ("Operaciones", "Dividendos", "Depósitos y retiradas"...),
// luego "Header" (define las columnas de esa sección hasta el próximo Header) o "Data" (una fila).
// Una misma sección puede tener varios bloques de columnas distintos (p.ej. Acciones vs Forex),
// por eso se recuerda el Header más reciente de CADA sección por separado.
//
// Aquí vive:
//  - parseIbkrStatement: extrae efectivo, dividendos, acciones y las ejecuciones de OPCIONES.
//  - planOptionImport: convierte las ejecuciones de opciones en operaciones de la bitácora
//    (aperturas, cierres, vencimientos, rolls, asignaciones, spreads), emparejándolas con lo que ya
//    está guardado, y separa lo que no se puede decidir con seguridad ("dudas").

export function parseCsvLine(line) {
  const out = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; } else { inQuotes = false; }
      } else cur += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

export function ibkrNum(s) {
  if (s == null || s === "" || s === "--") return null;
  const n = Number(String(s).replace(/,/g, ""));
  return Number.isFinite(n) ? n : null;
}

const MONTHS = { JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6, JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12 };

// "ADM 18DEC26 60 C" -> { ticker: "ADM", expiration: "2026-12-18", strike: 60, optionType: "call" }
export function parseOptionSymbol(sym) {
  const m = String(sym || "").trim().match(/^(.+?)\s+(\d{1,2})([A-Z]{3})(\d{2})\s+([\d.]+)\s+([CP])$/);
  if (!m) return null;
  const mon = MONTHS[m[3]];
  if (!mon) return null;
  const expiration = `${2000 + Number(m[4])}-${String(mon).padStart(2, "0")}-${String(Number(m[2])).padStart(2, "0")}`;
  return { ticker: m[1].trim(), expiration, strike: Number(m[5]), optionType: m[6] === "C" ? "call" : "put" };
}

export function parseIbkrStatement(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const headersBySection = {};
  const cash = [];
  const dividends = [];
  const stocks = [];
  const options = [];
  const cashSettlements = [];
  let skippedAssignmentRows = 0;
  let seq = 0;
  let periodEnd = null, navFinal = null, navCash = null, navTwr = null, fromJanuary = false, baseCurrency = "EUR";
  const MESES = { enero: 1, febrero: 2, marzo: 3, abril: 4, mayo: 5, junio: 6, julio: 7, agosto: 8, septiembre: 9, setiembre: 9, octubre: 10, noviembre: 11, diciembre: 12 };
  for (const line of lines) {
    const cols = parseCsvLine(line);
    if (cols.length < 2) continue;
    const section = cols[0].trim();
    const kind = cols[1].trim();
    if (kind === "Header") {
      headersBySection[section] = cols.slice(2);
      continue;
    }
    if (kind !== "Data") continue;
    const headers = headersBySection[section];
    if (!headers) continue;
    const row = {};
    headers.forEach((h, i) => { row[h.trim()] = cols[2 + i]; });

    if (section === "Statement" && (row["Nombre del campo"] || "").trim() === "Period") {
      fromJanuary = /^(Enero|January) 1,/.test(row["Valor del campo"] || "");
      // "Enero 1, 2020 - Diciembre 31, 2020" -> fecha final del extracto
      const m = String(row["Valor del campo"] || "").split("-").pop().trim().match(/^([A-Za-zÁÉÍÓÚáéíóú]+)\s+(\d{1,2}),\s*(\d{4})$/);
      const mes = m ? MESES[m[1].toLowerCase()] : null;
      if (mes) periodEnd = `${m[3]}-${String(mes).padStart(2, "0")}-${String(m[2]).padStart(2, "0")}`;
    } else if (section === "Información sobre la cuenta" && (row["Nombre del campo"] || "").trim() === "Divisa base") {
      baseCurrency = (row["Valor del campo"] || "EUR").trim();
    } else if (section === "Valor liquidativo" && (row["Clase de activo"] || "").trim() === "Efectivo") {
      navCash = ibkrNum(row["Actual (total)"]);
    } else if (section === "Valor liquidativo" && row["Tasa de rendimiento ponderada por tiempo"]) {
      navTwr = parseFloat(row["Tasa de rendimiento ponderada por tiempo"]);
    } else if (section === "Cambio en NAV" && (row["Nombre del campo"] || "").trim() === "Valor final") {
      navFinal = ibkrNum(row["Valor del campo"]);
    } else if (section === "Opción de liquidación en efectivo") {
      // "Asignación ( XSP 31MAR23 408 C )" con el importe cargado (-) o abonado (+) al vencer una opción sobre índice
      const desc = String(row["Descripción"] || "");
      const m = desc.match(/\(\s*([^)]+?)\s*\)/);
      const sym = m ? parseOptionSymbol(m[1]) : null;
      const amount = ibkrNum(row["Cantidad"]);
      const date = String(row["Fecha"] || "").split(",")[0].trim();
      if (!sym || amount == null || !date) continue;
      cashSettlements.push({ ...sym, date, amount, currency: row["Divisa"] || "USD" });
    } else if (section === "Depósitos y retiradas") {
      const amount = ibkrNum(row["Cantidad"]);
      const date = (row["Fecha de liquidación"] || "").trim();
      if (amount == null || !date) continue; // fila "Total"
      cash.push({ date, amount: Math.abs(amount), type: amount >= 0 ? "deposit" : "withdrawal", currency: row["Divisa"] || "USD", raw: row["Descripción"] || "" });
    } else if (section === "Dividendos") {
      const amount = ibkrNum(row["Cantidad"]);
      const date = (row["Fecha"] || "").trim();
      const desc = row["Descripción"] || "";
      const m = desc.match(/^([A-Z0-9.]+)\(/);
      if (amount == null || !date || !m) continue; // fila "Total" u otra sin ticker reconocible
      dividends.push({ date, ticker: m[1], amount, currency: row["Divisa"] || "USD", raw: desc });
    } else if (section === "Operaciones") {
      const category = row["Categoría de activo"] || "";
      const discriminator = row["DataDiscriminator"] || "";
      if (discriminator !== "Order") continue; // filas de subtotal/total
      const codes = (row["Código"] || "").split(";").map((c) => c.trim()).filter(Boolean);
      const qty = ibkrNum(row["Cantidad"]);
      const price = ibkrNum(row["Precio trans."]);
      const dateRaw = row["Fecha/Hora"] || "";
      const [date, timeRaw] = dateRaw.split(",").map((x) => x.trim());
      const commission = Math.abs(ibkrNum(row["Tarifa/com."]) ?? ibkrNum(row["Com. entrante EUR"]) ?? 0);
      if (qty == null || price == null || !date) continue;
      if (category === "Acciones") {
        // Las acciones que genera una asignación ("A") o un ejercicio ("Ex") se crean al dar de alta
        // la asignación de la opción correspondiente; importarlas aquí las duplicaría.
        if (codes.includes("A") || codes.includes("Ex")) { skippedAssignmentRows++; continue; }
        if (!row["Símbolo"]) continue;
        stocks.push({ date, ticker: row["Símbolo"], qty: Math.abs(qty), price: Math.abs(price), action: qty >= 0 ? "buy" : "sell", commission, currency: row["Divisa"] || "USD", time: timeRaw || "00:00:00", codes });
      } else if (category.startsWith("Opciones")) {
        const sym = parseOptionSymbol(row["Símbolo"]);
        if (!sym) continue;
        options.push({ seq: seq++, ...sym, date, time: timeRaw || "00:00:00", ts: `${date} ${timeRaw || "00:00:00"}`, qty, price: Math.abs(price), commission, codes, currency: row["Divisa"] || "USD", raw: row["Símbolo"] });
      }
    }
  }
  const nav = periodEnd && navFinal != null ? { date: periodEnd, value: navFinal, currency: baseCurrency, cash: navCash, twr: fromJanuary ? navTwr : null } : null;
  return { cash, dividends, stocks, options, skippedAssignmentRows, nav, cashSettlements };
}

// ----------------------------------------------------------------------------
// Opciones: de ejecuciones de IBKR a operaciones de la bitácora
// ----------------------------------------------------------------------------
const PRICE_TOL = 0.015;
const dayDiff = (a, b) => Math.abs((new Date(a + "T00:00:00Z") - new Date(b + "T00:00:00Z")) / 86400000);
const addDays = (d, n) => { const x = new Date(d + "T00:00:00Z"); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const fmt = (n) => (Math.round(n * 10000) / 10000).toString();
// SPXW/NDXP/RUTW son los semanales del mismo índice: en la bitácora se suelen apuntar como SPX/NDX/RUT
const CANON = { SPXW: "SPX", NDXP: "NDX", RUTW: "RUT" };
const canon = (tk) => CANON[tk] || tk;
const legKey = (ticker, expiration, strike, optionType) => `${canon(ticker)}|${expiration}|${strike}|${optionType}`;
const tradeLegKey = (t, l) => legKey(t.ticker, l.expiration || t.expiration, l.strike, l.optionType);
const fillKey = (f) => legKey(f.ticker, f.expiration, f.strike, f.optionType);
const contractLabel = (f) => `${f.ticker} ${f.expiration} ${f.strike}${f.optionType === "call" ? "C" : "P"}`;
const legText = (l, t) => `${l.action === "sell" ? "Venta" : "Compra"} ${l.optionType === "put" ? "Put" : "Call"} ${l.strike} (venc. ${l.expiration || t.expiration})`;

// Une las ejecuciones parciales ("P") de una misma orden: mismo día, contrato, sentido y apertura/cierre.
function mergePartials(fills) {
  const out = [];
  const byKey = new Map();
  for (const f of fills) {
    const cls = f.codes.includes("C") ? "C" : "O";
    const isPartial = f.codes.includes("P");
    const key = `${f.date}|${fillKey(f)}|${Math.sign(f.qty)}|${cls}`;
    const prev = isPartial ? byKey.get(key) : null;
    if (prev) {
      const q1 = Math.abs(prev.qty);
      const q2 = Math.abs(f.qty);
      prev.price = (prev.price * q1 + f.price * q2) / (q1 + q2);
      prev.qty += f.qty;
      prev.commission += f.commission;
      prev.codes = [...new Set([...prev.codes, ...f.codes])];
      prev.merged = (prev.merged || 1) + 1;
    } else {
      const copy = { ...f, codes: [...f.codes] };
      out.push(copy);
      if (isPartial) byKey.set(key, copy);
    }
  }
  return out;
}

const INDEX_TICKERS = ["XSP", "SPX", "SPXW", "NDX", "NDXP", "RUT", "RUTW", "VIX"];
export function planOptionImport(rawFills, existingTrades, cashSettlements = []) {
  const fills = mergePartials([...rawFills].sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : a.seq - b.seq)));
  // "libro" simulado: lo que ya hay guardado + lo que se vaya creando en esta importación
  const book = existingTrades
    .filter((t) => t.type === "option")
    .map((t) => ({ ...t, legs: (t.legs || []).map((l) => ({ ...l })), _ext: true }));
  // Liquidaciones en efectivo de índices: precio de cierre por contrato de la pata asignada/ejercida
  // = |importe| / (100 × contratos asignados ese día en ese contrato)
  const settleAmount = new Map();
  for (const c of cashSettlements) {
    const k = `${c.date}|${fillKey(c)}`;
    settleAmount.set(k, (settleAmount.get(k) || 0) + c.amount);
  }
  const settleQty = new Map();
  for (const f of fills) {
    if (INDEX_TICKERS.includes(f.ticker) && (f.codes.includes("A") || f.codes.includes("Ex"))) {
      const k = `${f.date}|${fillKey(f)}`;
      settleQty.set(k, (settleQty.get(k) || 0) + Math.abs(f.qty));
    }
  }
  const settledPriceOf = (f) => {
    if (!INDEX_TICKERS.includes(f.ticker) || !(f.codes.includes("A") || f.codes.includes("Ex"))) return null;
    const k = `${f.date}|${fillKey(f)}`;
    if (!settleAmount.has(k) || !settleQty.get(k)) return null;
    return Math.round((Math.abs(settleAmount.get(k)) / (100 * settleQty.get(k))) * 10000) / 10000;
  };
  const ops = [];
  let opSeq = 0;
  let tempSeq = 0;

  const ref = (t) => (t._ext ? { id: t.id } : { temp: t.id });
  const addOp = (op) => { ops.push({ opId: `op${opSeq++}`, ...op }); return ops[ops.length - 1]; };
  const doubt = (f, title, reason, extra = {}) =>
    addOp({ kind: extra.kind || "doubt", status: "doubt", date: f.date, ticker: f.ticker, title, reason, ...extra });

  // Una orden de varias patas con cantidades distintas (p.ej. 1/2/1) se representa como la bitácora
  // la guarda: nº de contratos = máximo común divisor y las patas "más gordas" repetidas.
  const gcd = (a, b) => (b === 0 ? a : gcd(b, a % b));
  function expandLegs(batch) {
    const qtys = batch.map((f) => Math.abs(f.qty));
    if (qtys.some((q) => !Number.isInteger(q))) return null;
    const g = qtys.reduce((x, y) => gcd(x, y));
    const legs = [];
    batch.forEach((f) => { for (let i = 0; i < Math.abs(f.qty) / g; i++) legs.push(f); });
    return legs.length <= 4 ? { qty: g, legFills: legs } : null;
  }
  const multisetKey = (keys) => [...keys].sort().join("&");

  // --- ¿está ya registrada esta apertura? ---
  function findExistingOpen(batch, qty, legFills) {
    const keys = multisetKey(legFills.map(fillKey));
    let similar = null;
    for (const t of book) {
      if (!t._ext || canon(t.ticker) !== canon(batch[0].ticker) || t.legs.length !== legFills.length) continue;
      if (multisetKey(t.legs.map((l) => tradeLegKey(t, l))) !== keys) continue;
      if (dayDiff(t.date, batch[0].date) > 1 || Math.abs(t.qty - qty) > 0.0001) continue;
      const sameSides = batch.every((f) => t.legs.filter((l) => tradeLegKey(t, l) === fillKey(f)).every((l) => l.action === (f.qty < 0 ? "sell" : "buy")));
      if (!sameSides) continue;
      const samePrices = batch.every((f) => t.legs.filter((l) => tradeLegKey(t, l) === fillKey(f)).every((l) => Math.abs(l.price - f.price) <= PRICE_TOL));
      if (samePrices) return { trade: t, exact: true };
      similar = { trade: t, exact: false };
    }
    return similar;
  }

  // --- ¿está ya registrado este cierre de una pata? ---
  function findExistingClose(f) {
    const need = Math.abs(f.qty);
    const isExpiry = f.codes.includes("Ep");
    const isAssign = f.codes.includes("A") || f.codes.includes("Ex");
    for (const t of book) {
      if (!t._ext || canon(t.ticker) !== canon(f.ticker) || t.status === "open" || !t.closeDate) continue;
      const ratio = need / t.qty;
      if (!Number.isInteger(ratio) || ratio < 1) continue;
      const inWindow = t.legs.length === 1 ? dayDiff(t.closeDate, f.date) <= 1 : f.date >= addDays(t.date, -1) && f.date <= addDays(t.closeDate, 1);
      const expiredSame = isExpiry && t.legs.length === 1 && (t.legs[0].expiration || t.expiration) === f.expiration;
      if (!inWindow && !expiredSame) continue;
      const ls = t.legs.filter((x) => tradeLegKey(t, x) === fillKey(f));
      if (!ls.length) continue;
      if (isAssign && t.status === "assigned") return t;
      const sp = settledPriceOf(f);
      if (isAssign && sp != null && ls.every((l) => l.closePrice != null && Math.abs(l.closePrice - sp) <= PRICE_TOL)) return t;
      if (isExpiry && ls.every((l) => l.closePrice == null || Math.abs(l.closePrice) <= PRICE_TOL)) return t;
      if (!isExpiry && !isAssign && ls.every((l) => l.closePrice != null && Math.abs(l.closePrice - f.price) <= PRICE_TOL)) return t;
    }
    return null;
  }

  // --- trades abiertos del libro que puede cerrar esta ejecución ---
  function openLegCandidates(f) {
    const needAction = f.qty > 0 ? "sell" : "buy"; // comprar cierra una corta; vender cierra una larga
    return book
      .filter((t) => t.status === "open" && canon(t.ticker) === canon(f.ticker) && t.date <= f.date
        && t.legs.some((l, i) => tradeLegKey(t, l) === fillKey(f) && l.action === needAction && !(t._pend && t._pend[i])))
      .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  }

  function handleOpen(batch) {
    const f0 = batch[0];
    const ex = expandLegs(batch);
    const title = batch.length === 1
      ? `${f0.qty < 0 ? "Venta" : "Compra"} ${Math.abs(f0.qty)}× ${f0.optionType === "put" ? "Put" : "Call"} ${f0.ticker} ${f0.strike} @ ${fmt(f0.price)} (venc. ${f0.expiration})`
      : `Apertura spread en ${f0.ticker}: ${batch.map((f) => `${f.qty < 0 ? "V" : "C"}${Math.abs(f.qty)} ${f.strike}${f.optionType === "call" ? "C" : "P"} ${f.expiration.slice(2)} @${fmt(f.price)}`).join(" · ")}`;
    if (!ex) return doubt(f0, title, "No cabe en la bitácora (máximo 4 patas por operación, cantidades enteras). Dime cómo lo apuntas.", { kind: "open" });
    const dupe = findExistingOpen(batch, ex.qty, ex.legFills);
    if (dupe && dupe.exact) {
      return addOp({ kind: "open", status: "dup", date: f0.date, ticker: f0.ticker, title, reason: "Ya está registrada.", ref: ref(dupe.trade) });
    }
    if (dupe && !dupe.exact) {
      return addOp({ kind: "open", status: "doubt", date: f0.date, ticker: f0.ticker, title, reason: "Hay una operación igual en la bitácora (mismo contrato, fecha y cantidad) pero con otro precio de entrada. ¿Es la misma? Si lo es, corrige el precio a mano; si no, dímelo." });
    }
    // iron condor / 4 patas que la bitácora guarda como dos verticales (put y call por separado)
    if (batch.length === 4) {
      const parts = ["put", "call"].map((ot) => batch.filter((f) => f.optionType === ot));
      if (parts.every((g) => g.length === 2)) {
        const found = parts.map((g) => { const e = expandLegs(g); return e && findExistingOpen(g, e.qty, e.legFills); });
        if (found.every((d) => d && d.exact)) {
          return addOp({ kind: "open", status: "dup", date: f0.date, ticker: f0.ticker, title, reason: "Ya está registrada (como dos spreads).", ref: ref(found[0].trade) });
        }
      }
    }
    // misma operación ejecutada en varias órdenes y apuntada en la bitácora como una sola de más contratos
    {
      const keys = multisetKey(ex.legFills.map(fillKey));
      const agg = book.find((t) => t._ext && canon(t.ticker) === canon(f0.ticker) && t.legs.length === ex.legFills.length
        && multisetKey(t.legs.map((l) => tradeLegKey(t, l))) === keys && dayDiff(t.date, f0.date) <= 1
        && t.qty > ex.qty && (t._covered || 0) + ex.qty <= t.qty + 0.0001
        && batch.every((f) => t.legs.filter((l) => tradeLegKey(t, l) === fillKey(f)).every((l) => l.action === (f.qty < 0 ? "sell" : "buy") && Math.abs(l.price - f.price) <= 0.06)));
      if (agg) {
        agg._covered = (agg._covered || 0) + ex.qty;
        return addOp({ kind: "open", status: "dup", date: f0.date, ticker: f0.ticker, title, reason: "Ya está registrada (agrupada con otra orden).", ref: ref(agg) });
      }
    }
    const legExps = ex.legFills.map((f) => f.expiration);
    const multiExp = new Set(legExps).size > 1;
    const legs = ex.legFills.map((f) => ({
      action: f.qty < 0 ? "sell" : "buy", optionType: f.optionType, strike: f.strike, price: Math.round(f.price * 10000) / 10000, closePrice: null,
      ...(multiExp ? { expiration: f.expiration } : {}),
      // comisión real de IBKR de esta pata (la ejecución se reparte entre las patas que representa)
      commission: Math.round((f.commission / ex.legFills.filter((x) => x === f).length) * 10000) / 10000,
    }));
    const t = {
      id: `tmp${tempSeq++}`, type: "option", ticker: f0.ticker, date: f0.date, qty: ex.qty, legs, status: "open",
      expiration: [...legExps].sort()[0], commission: Math.round(batch.reduce((s, f) => s + f.commission, 0) * 10000) / 10000,
      closeCommission: 0, currency: f0.currency, rolledFromId: null, _ext: false,
    };
    book.push(t);
    return addOp({ kind: "open", status: "new", date: f0.date, ticker: f0.ticker, title, tempId: t.id, trade: { ...t, legs: legs.map((l) => ({ ...l })) } });
  }

  // Cierra una o varias patas de un trade. En spreads, las patas pueden cerrarse en días distintos:
  // se van acumulando y la operación se da por cerrada cuando están TODAS cerradas (fecha = la última).
  function closeLegs(t, f, count) {
    const needAction = f.qty > 0 ? "sell" : "buy";
    t._pend = t._pend || {};
    t._pendMeta = t._pendMeta || { commission: 0, lastDate: t.date, hasAssign: false, expiryOnly: true, lines: [] };
    let done = 0;
    t.legs.forEach((l, i) => {
      if (done < count && tradeLegKey(t, l) === fillKey(f) && l.action === needAction && !t._pend[i]) {
        const isExpiry = f.codes.includes("Ep");
        const sp = settledPriceOf(f);
        t._pend[i] = { price: sp != null ? sp : isExpiry || f.codes.includes("A") || f.codes.includes("Ex") ? 0 : Math.round(f.price * 10000) / 10000, comm: (f.commission * t.qty) / Math.abs(f.qty) || 0 };
        if (sp == null && (f.codes.includes("A") || f.codes.includes("Ex"))) {
          t._pendMeta.assigned = t._pendMeta.assigned || [];
          t._pendMeta.assigned.push({ date: f.date, leg: { ...l } });
        }
        done++;
      }
    });
    const per = t.legs.length ? 1 : 1;
    t._pendMeta.commission += f.commission * (count * t.qty) / Math.abs(f.qty) || 0;
    if (f.date > t._pendMeta.lastDate) t._pendMeta.lastDate = f.date;
    const settled = settledPriceOf(f) != null;
    if (!settled && (f.codes.includes("A") || f.codes.includes("Ex"))) t._pendMeta.hasAssign = true;
    if (!f.codes.includes("Ep")) t._pendMeta.expiryOnly = false;
    t._pendMeta.lines.push(settled ? `liquid. efectivo ${f.strike}${f.optionType === "call" ? "C" : "P"} ${f.date.slice(5)} @${fmt(settledPriceOf(f))}` : `${f.codes.includes("Ep") ? "venc." : f.codes.includes("A") ? "asign." : f.codes.includes("Ex") ? "ejerc." : "cierre"} ${f.strike}${f.optionType === "call" ? "C" : "P"} ${f.date.slice(5)}${f.codes.includes("Ep") || f.codes.includes("A") ? "" : ` @${fmt(f.price)}`}`);
    return Object.keys(t._pend).length === t.legs.length;
  }

  function finalizeTrade(t, label) {
    const meta = t._pendMeta;
    const single = t.legs.length === 1;
    if (meta.hasAssign) {
      if (single && INDEX_TICKERS.includes(t.ticker)) {
        t.status = "closed";
        t.closeDate = meta.lastDate;
        doubt({ date: meta.lastDate, ticker: t.ticker }, label, "Opción sobre un índice liquidada en efectivo (no genera acciones) y no encuentro su importe en la sección \"Opción de liquidación en efectivo\" del informe. ¿Con qué precio de cierre la apunto?", { kind: "close" });
      } else if (single) {
        t.status = "assigned";
        t.closeDate = meta.lastDate;
        addOp({ kind: "assign", status: "new", date: meta.lastDate, ticker: t.ticker, title: label, ref: ref(t), trade: { ...t, legs: t.legs.map((l) => ({ ...l })) }, closeDate: meta.lastDate,
          reason: "Se creará también la compra/venta de acciones al precio del strike." });
      } else if (INDEX_TICKERS.includes(t.ticker)) {
        t.status = "closed";
        t.closeDate = meta.lastDate;
        doubt({ date: meta.lastDate, ticker: t.ticker }, `${label}`, "Spread sobre un índice liquidado en efectivo con una pata asignada/ejercida (no genera acciones). Dime cómo lo apuntas: ¿con qué precio de cierre pongo la pata liquidada?", { kind: "close" });
      } else {
        // spread con una pata asignada/ejercida: como en la bitácora (p.ej. PDD), la pata asignada queda a 0,
        // se crea la compra/venta de acciones al strike el día de la asignación y la otra pata se cierra a su precio.
        t.legs.forEach((l, i) => { l.closePrice = t._pend[i].price; if (t._pend[i].comm > 0) l.closeCommission = Math.round(t._pend[i].comm * 10000) / 10000; });
        const cc = Math.round(meta.commission * 10000) / 10000;
        t.status = "assigned";
        t.closeDate = meta.lastDate;
        t.closeCommission = cc;
        const stocks = (meta.assigned || []).map((a) => {
          const sellOpt = a.leg.action === "sell";
          const action = a.leg.optionType === "put" ? (sellOpt ? "buy" : "sell") : (sellOpt ? "sell" : "buy");
          return { date: a.date, action, price: a.leg.strike, shares: t.qty * 100, label: `${a.leg.action === "sell" ? "Venta" : "Compra"} ${a.leg.optionType === "put" ? "Put" : "Call"} ${a.leg.strike}`, expiration: a.leg.expiration || t.expiration };
        });
        addOp({ kind: "assign", status: "new", date: meta.lastDate, ticker: t.ticker, title: label, ref: ref(t), trade: { ...t, legs: t.legs.map((l) => ({ ...l })) }, closeDate: meta.lastDate, closeCommission: cc, stocks,
          reason: "Spread con pata asignada: se crearán las acciones al strike y la otra pata se cierra a su precio." });
      }
    } else {
      t.legs.forEach((l, i) => { l.closePrice = t._pend[i].price; if (t._pend[i].comm > 0) l.closeCommission = Math.round(t._pend[i].comm * 10000) / 10000; });
      const cc = meta.expiryOnly ? 0 : Math.round(meta.commission * 10000) / 10000;
      t.status = "closed";
      t.closeDate = meta.lastDate;
      t.closeCommission = cc;
      addOp({ kind: "close", status: "new", date: meta.lastDate, ticker: t.ticker, title: label, ref: ref(t), legs: t.legs.map((l) => ({ ...l })), closeDate: meta.lastDate, closeCommission: cc });
    }
    delete t._pend;
    delete t._pendMeta;
  }

  const tradeName = (t) => `${t.qty}× ${t.legs.length === 1 ? `${t.legs[0].optionType === "put" ? "Put" : "Call"} ${t.legs[0].strike}` : `spread ${t.legs.map((l) => `${l.action === "sell" ? "V" : "C"}${l.strike}${l.optionType === "call" ? "C" : "P"}`).join("/")}`} ${t.ticker} (venc. ${t.expiration}, abierta el ${t.date})`;

  function handleSingleClose(f) {
    const need = Math.abs(f.qty);
    const isExpiry = f.codes.includes("Ep");
    const isAssign = f.codes.includes("A") || f.codes.includes("Ex");
    const label = `${isAssign ? (f.codes.includes("Ex") ? "Ejercicio" : "Asignación") : isExpiry ? "Vencimiento" : "Cierre"} ${need}× ${f.optionType === "put" ? "Put" : "Call"} ${f.ticker} ${f.strike} (venc. ${f.expiration})${isExpiry || isAssign ? "" : ` @ ${fmt(f.price)}`}`;
    const dup = findExistingClose(f);
    if (dup) return addOp({ kind: "close", status: "dup", date: f.date, ticker: f.ticker, title: label, reason: "Ya está registrado.", ref: ref(dup) });
    const cands = openLegCandidates(f);
    // contratos que cierra cada candidato (nº de patas coincidentes × qty del trade)
    const needAction = f.qty > 0 ? "sell" : "buy";
    const unitsOf = (t) => t.qty * t.legs.filter((l, i) => tradeLegKey(t, l) === fillKey(f) && l.action === needAction && !(t._pend && t._pend[i])).length;
    let group = null;
    const exact = cands.find((t) => unitsOf(t) === need);
    if (exact) group = [exact];
    else {
      let acc = 0;
      const seq = [];
      for (const t of cands) { const u = unitsOf(t); if (acc + u <= need + 0.0001) { seq.push(t); acc += u; } if (Math.abs(acc - need) < 0.0001) break; }
      if (seq.length && Math.abs(acc - need) < 0.0001) group = seq;
    }
    if (!group) {
      if (cands.length) {
        const have = cands.map((t) => `${unitsOf(t)} contrato(s) en ${tradeName(t)}`).join("; ");
        return doubt(f, label, `No cuadra con lo abierto: se cierran ${need} contratos y en la bitácora hay ${have}. La bitácora no cierra la mitad de un trade. Dime cómo lo apuntas (p.ej. dividir la operación en dos).`, { kind: "close" });
      }
      return doubt(f, label, "No encuentro la apertura de este contrato en la bitácora (puede haberse abierto antes del periodo del informe o no estar registrada). Dime qué hacer: si me das precio y fecha de apertura la añado y la cierro.", { kind: "close" });
    }
    for (const t of group) {
      const legsHere = t.legs.filter((l, i) => tradeLegKey(t, l) === fillKey(f) && l.action === needAction && !(t._pend && t._pend[i])).length;
      const complete = closeLegs(t, f, legsHere);
      if (complete) finalizeTrade(t, `${t.legs.length === 1 ? label : `Cierre del spread: ${t._pendMeta.lines.join(" · ")}`}${group.length > 1 ? ` (lote del ${t.date})` : ""}`);
    }
  }

  function handleClose(batch) {
    for (const f of batch) handleSingleClose(f);
  }

  // --- recorre las ejecuciones agrupadas por (ticker, instante) ---
  const groups = [];
  for (const f of fills) {
    const last = groups[groups.length - 1];
    if (last && last.ticker === f.ticker && last.ts === f.ts) last.fills.push(f);
    else groups.push({ ticker: f.ticker, ts: f.ts, fills: [f] });
  }
  // fills del mismo ticker/instante pueden quedar separados por otros tickers: reagrupa
  const merged = new Map();
  const order = [];
  for (const g of groups) {
    const k = `${g.ticker}|${g.ts}`;
    if (!merged.has(k)) { merged.set(k, { ticker: g.ticker, ts: g.ts, fills: [] }); order.push(k); }
    merged.get(k).fills.push(...g.fills);
  }

  for (const k of order) {
    const g = merged.get(k);
    const closeFills = g.fills.filter((f) => f.codes.includes("C"));
    const openFills = g.fills.filter((f) => !f.codes.includes("C"));
    // ¿es un roll? (un cierre y una apertura del mismo tipo de opción en el mismo instante, una pata cada uno)
    if (closeFills.length === 1 && openFills.length === 1) {
      const c = closeFills[0];
      const o = openFills[0];
      const plain = !c.codes.some((x) => ["Ep", "A", "Ex"].includes(x));
      if (plain && c.optionType === o.optionType && Math.sign(c.qty) === -Math.sign(o.qty) && Math.abs(c.qty) === Math.abs(o.qty)
        && !findExistingClose(c) && !findExistingOpen([o], Math.abs(o.qty), [o])) {
        const cands = openLegCandidates(c).filter((t) => t.legs.length === 1);
        const old = cands.find((t) => Math.abs(t.qty - Math.abs(c.qty)) < 0.0001);
        if (old) {
          const closePrice = Math.round(c.price * 10000) / 10000;
          const oldLegsBefore = old.legs.map((l) => ({ ...l }));
          old.legs[0].closePrice = closePrice;
          old.status = "rolled";
          old.closeDate = c.date;
          old.closeCommission = c.commission;
          const nt = {
            id: `tmp${tempSeq++}`, type: "option", ticker: o.ticker, date: o.date, qty: old.qty,
            legs: [{ action: old.legs[0].action, optionType: o.optionType, strike: o.strike, price: Math.round(o.price * 10000) / 10000, closePrice: null }],
            status: "open", expiration: o.expiration, commission: o.commission, closeCommission: 0, currency: o.currency, rolledFromId: old.id, _ext: false,
          };
          book.push(nt);
          addOp({
            kind: "roll", status: "new", date: c.date, ticker: c.ticker,
            title: `Roll ${old.qty}× ${c.optionType === "put" ? "Put" : "Call"} ${c.ticker}: ${c.strike} (venc. ${c.expiration}) @ ${fmt(c.price)}  →  ${o.strike} (venc. ${o.expiration}) @ ${fmt(o.price)}`,
            ref: ref(old), oldLegsBefore, closePrice, closeCommission: c.commission, newTrade: { ...nt, legs: nt.legs.map((l) => ({ ...l })) }, tempId: nt.id,
            reason: `Se enlaza con la opción abierta el ${old.date}.`,
          });
          continue;
        }
      }
    }
    // Cierres primero (mismo instante), luego aperturas; los de varias patas se agrupan como spread
    if (closeFills.length) handleClose(closeFills);
    if (openFills.length) {
      // Una orden con varias patas del mismo instante = un spread. Se separan por si una pata "extra" no encaja.
      handleOpen(openFills);
    }
  }

  // spreads con alguna pata cerrada pero no todas
  for (const t of book) {
    if (t._pend && t._pendMeta && t.status === "open") {
      doubt({ date: t._pendMeta.lastDate, ticker: t.ticker }, `Spread parcialmente cerrado: ${tradeName(t)}`, `En el informe solo se cierran ${Object.keys(t._pend).length} de ${t.legs.length} patas (${t._pendMeta.lines.join(" · ")}). Las demás siguen abiertas o falta su cierre. No lo cierro hasta que estén todas.`, { kind: "close" });
    }
  }
  const summary = {
    total: ops.length,
    new: ops.filter((o) => o.status === "new").length,
    dup: ops.filter((o) => o.status === "dup").length,
    doubt: ops.filter((o) => o.status === "doubt").length,
  };
  return { ops, summary };
}
