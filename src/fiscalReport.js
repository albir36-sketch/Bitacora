// Informe en Excel para el asesor fiscal: operaciones del año y cómo se declaran.
// buildFiscalReport es puro (devuelve las hojas) para poder comprobarlo fuera de la aplicación.
import { carryForward, computeFiscal, ETC_TICKERS } from "./fiscal.js";

const FONT = "Calibri";
const sum = (a, f) => a.reduce((s, x) => s + (f(x) || 0), 0);
const dmy = (iso) => (iso ? String(iso).slice(0, 10).split("-").reverse().join("/") : "");
const es = (n, d = 2) => Number(n).toLocaleString("es-ES", { minimumFractionDigits: d, maximumFractionDigits: d, useGrouping: "always" });
const isOption = (e) => e.kind.startsWith("opcion");

// Fondos y productos cotizados que han pasado por la bitácora (el resto se trata como acción).
const PRODUCT = {
  IBIT: "ETF de EE. UU. (fideicomiso de bitcoin)", S500: "ETF", FBTC: "ETF de EE. UU. (fideicomiso de bitcoin)",
  "4GLD": "ETC de oro (título de deuda)", XAD6: "ETC de plata (título de deuda)",
};
const isEtc = (t) => ETC_TICKERS.has(t);
// Nombres de lo que no tiene ficha en «Análisis»
const EXTRA_NAMES = {
  "4GLD": "Xetra-Gold", IBIT: "iShares Bitcoin Trust", FBTC: "Fidelity Wise Origin Bitcoin Fund", SPXW: "Índice S&P 500", SPX: "Índice S&P 500",
  XSP: "Índice S&P 500 (mini)", QQQ: "Invesco QQQ Trust", ABBV: "AbbVie", ABT: "Abbott Laboratories", ARE: "Alexandria Real Estate Equities",
  CPRX: "Catalyst Pharmaceuticals", DXCM: "DexCom", ANT: "Anthropic", MMM: "3M", CVS: "CVS Health", BBY: "Best Buy", REP: "Repsol", RED: "Redeia", REE: "Redeia",
  ENG: "Enagás", TFA: "Telefónica (código de IBKR tras un ajuste)", TEF: "Telefónica", ACS: "ACS", AXP: "American Express", GOOG: "Alphabet",
};
const NATURE = { opcion_cerrada: "Cerrada o vencida", opcion_rolada: "Rolada (cerrada y abierta otra)", opcion_asignada: "Asignada o ejercida" };

export function buildFiscalReport({ trades, dividends, cashTx, rates, ratesSource, names = {}, year, today }) {
  const opts = { rates, today };
  const res = computeFiscal(trades, { ...opts, method: "v2172", fx: "transmision" });
  const ev = res.events.filter((e) => e.year === year);
  const allSales = ev.filter((e) => e.kind === "venta_acciones" || e.kind === "corto");
  const allReleased = ev.filter((e) => e.kind === "perdida_liberada");
  const sales = allSales.filter((e) => !e.rcm), released = allReleased.filter((e) => !e.rcm);
  const options = ev.filter(isOption);
  const rate = (cur, d) => (!cur || cur === "EUR" ? 1 : res.rateFor(cur, d));
  const conv = (n, cur, d) => { const r = rate(cur, d); return r ? n / r : null; };
  const inYear = (x) => Number(x.date.slice(0, 4)) === year;
  const name = (t) => names[t] || EXTRA_NAMES[t] || t;
  const kindOf = (t) => PRODUCT[t] || "Acción";

  // ---- celdas ----
  const base = { fontFamily: FONT, alignVertical: "top" };
  const H = (v) => ({ ...base, value: v, type: String, fontWeight: "bold", backgroundColor: "#1F3A5F", textColor: "#FFFFFF", wrap: true, alignVertical: "center" });
  const T = (v, x = {}) => (v == null || v === "" ? null : { ...base, value: String(v), type: String, wrap: true, ...x });
  const B = (v, x = {}) => T(v, { fontWeight: "bold", ...x });
  const N = (v, x = {}) => (v == null || Number.isNaN(v) ? null : { ...base, value: Math.round(v * 1e6) / 1e6, type: Number, format: "#,##0.00", ...x });
  const Q = (v) => N(v, { format: "#,##0.####" });
  const R = (v) => N(v, { format: "0.0000" });
  const D = (iso) => (iso ? { ...base, value: new Date(`${String(iso).slice(0, 10)}T00:00:00Z`), type: Date, format: "dd/mm/yyyy" } : null);
  const title = (v) => [{ ...base, value: v, type: String, fontWeight: "bold", fontSize: 14 }];
  const TOT = { fontWeight: "bold", topBorderStyle: "thin", backgroundColor: "#EAF0F7" };
  const cols = (...w) => w.map((width) => ({ width }));

  // ---- acciones y ETF ----
  const toRows = (list) => list.map((e) => ({
    e, r: rate(e.currency, e.date), trans: conv(e.proceedsNative, e.currency, e.date), acq: conv(e.costNative, e.currency, e.date),
    lots: e.kind === "corto" ? `Venta en corto del ${dmy(e.shortDate)}` : e.lots.map((l) => `${es(l.qty, 0)} del ${dmy(l.date)} a ${es(l.price)}`).join("; "),
  }));
  const saleRows = toRows(sales);
  const stockNet = sum(sales, (e) => e.eur) + sum(released, (e) => e.eur);
  const etcs = [...new Set(ev.filter((e) => !isOption(e) && isEtc(e.ticker)).map((e) => e.ticker))];
  const etcNet = sum(ev.filter((e) => !isOption(e) && isEtc(e.ticker)), (e) => e.eur);
  const salesSheet = (sales, released, saleRows) => [
    ["Fecha de venta", "Ticker", "Empresa", "Tipo", "Operación", "Cantidad", "Compras que se consumen (FIFO) y precio fiscal", "Divisa", "Valor de transmisión (divisa)", "Valor de adquisición (divisa)", "Resultado (divisa)", "Cambio (por 1 €)", "Valor de transmisión (€)", "Valor de adquisición (€)", "Resultado (€)", "Pérdida aplazada por los 2 meses (€)", "Computa este año (€)"].map(H),
    ...saleRows.map(({ e, r, trans, acq, lots }) => [D(e.date), T(e.ticker), T(name(e.ticker)), T(kindOf(e.ticker)), T(e.kind === "corto" ? "Cierre de corto" : "Venta"), Q(e.qty), T(lots), T(e.currency), N(e.proceedsNative), N(e.costNative), N(e.grossNative), R(r), N(trans), N(acq), N(e.grossEur), e.deferredEur ? N(e.deferredEur) : null, N(e.eur)]),
    ...released.map((e) => [D(e.date), T(e.ticker), T(name(e.ticker)), T(kindOf(e.ticker)), T("Pérdida aplazada que ahora computa"), Q(e.qty), T(`Viene de la venta del ${dmy(e.fromSaleDate)}; al cambio de ese día`), T(e.currency), null, null, N(e.native), R(rate(e.currency, e.fromSaleDate)), null, null, N(e.eur), null, N(e.eur)]),
    [B("Total", TOT), ...Array(11).fill(B(" ", TOT)), N(sum(saleRows, (x) => x.trans), TOT), N(sum(saleRows, (x) => x.acq), TOT), N(sum(sales, (e) => e.grossEur) + sum(released, (e) => e.eur), TOT), N(sum(sales, (e) => e.deferredEur), TOT), N(sum(sales, (e) => e.eur) + sum(released, (e) => e.eur), TOT)],
  ];
  const stockSheet = salesSheet(sales, released, saleRows);
  const etcSales = allSales.filter((e) => e.rcm), etcReleased = allReleased.filter((e) => e.rcm);
  const etcRows = toRows(etcSales);

  // ---- opciones ----
  const optNet = sum(options, (e) => e.eur);
  const optionSheet = [
    ["Fecha de cierre", "Fecha de apertura", "Subyacente", "Cómo acabó", "Contratos", "Detalle (V = vendida, C = comprada)", "Precio de mercado el día de la asignación", "Divisa", "Cobrado (divisa)", "Pagado (divisa)", "Comisiones (divisa)", "Resultado (divisa)", "Cambio (por 1 €)", "Valor de transmisión (€)", "Valor de adquisición (€)", "Resultado (€)"].map(H),
    ...options.map((e) => [D(e.date), D(e.openDate), T(e.ticker), T(NATURE[e.kind]), Q(e.qty), T(e.desc), N(e.marketValue), T(e.currency), N(e.inNative), N(e.outNative), N(e.commNative), N(e.native), R(rate(e.currency, e.date)), N(conv(e.inNative, e.currency, e.date)), N(conv(e.outNative + e.commNative, e.currency, e.date)), N(e.eur)]),
    [B("Total", TOT), ...Array(12).fill(B(" ", TOT)), N(sum(options, (e) => conv(e.inNative, e.currency, e.date)), TOT), N(sum(options, (e) => conv(e.outNative + e.commNative, e.currency, e.date)), TOT), N(optNet, TOT)],
  ];

  // ---- dividendos ----
  const divs = dividends.filter(inYear).sort((a, b) => a.date.localeCompare(b.date));
  const divEur = (d) => conv(d.amount, d.currency, d.date);
  const divTotal = sum(divs, divEur);
  const dividendSheet = [
    ["Fecha de cobro", "Ticker", "Empresa", "Divisa", "Bruto (divisa)", "Cambio (por 1 €)", "Bruto (€)"].map(H),
    ...divs.map((d) => [D(d.date), T(d.ticker), T(name(d.ticker)), T(d.currency), N(d.amount), R(rate(d.currency, d.date)), N(divEur(d))]),
    [B("Total", TOT), ...Array(5).fill(B(" ", TOT)), N(divTotal, TOT)],
  ];

  // ---- retenciones, intereses y tarifas (totales anuales importados de IBKR) ----
  const other = cashTx.filter(inYear).map((c) => {
    const n = c.notes || "";
    const k = /^Retenciones/i.test(n) ? "ret" : /^Intereses/i.test(n) ? "int" : /^(Tarifas|Ajustes de comisi)/i.test(n) ? "fee" : null;
    if (!k) return null;
    const signed = c.type === "withdrawal" ? -c.amount : c.amount;
    return { k, n, currency: c.currency, signed, date: c.date, eur: conv(signed, c.currency, c.date) };
  }).filter(Boolean);
  const pick = (k, f = () => true) => sum(other.filter((o) => o.k === k && f(o)), (o) => o.eur);
  const retEs = 0 - pick("ret", (o) => o.currency === "EUR"), retEx = 0 - pick("ret", (o) => o.currency !== "EUR");
  const intPos = pick("int", (o) => o.signed > 0), intNeg = pick("int", (o) => o.signed < 0), fees = 0 - pick("fee");
  const KL = { ret: "Retención sobre dividendos", int: "Intereses (neto del año)", fee: "Tarifas de la cuenta" };
  const otherSheet = [
    ["Concepto", "Detalle", "Divisa", "Importe (divisa)", "Cambio a 31/12 (por 1 €)", "Importe (€)"].map(H),
    ...other.map((o) => [T(KL[o.k]), T(o.n), T(o.currency), N(o.signed), R(rate(o.currency, o.date)), N(o.eur)]),
  ];

  // ---- aplazadas ----
  const defer = res.deferrals.filter(inYear);
  const pending = res.pendingDeferred.filter((d) => Number(d.saleDate.slice(0, 4)) <= year);
  const deferSheet = [
    title(`Ventas de ${year} con la pérdida aplazada por la regla de los dos meses`),
    [T("La pérdida se aplaza el día de la venta y computa cuando se venden las acciones que la bloquean. Las que computan este año ya están sumadas en el resultado de «Acciones y ETF».", { columnSpan: 9 })],
    ["Fecha de la venta", "Ticker", "Acciones vendidas", "Acciones bloqueadas", "La bloquean las compras de", "Pérdida aplazada (€)", "Acciones que la bloqueaban, vendidas el", `Computa en ${year} (€)`, `Queda para después de ${year} (€)`].map(H),
    ...(defer.length ? defer.map((d) => {
      const rel = res.releases.filter((r) => r.ticker === d.ticker && r.fromSaleDate === d.date);
      const inY = sum(rel.filter((r) => Number(r.date.slice(0, 4)) === year), (r) => r.eur);
      return [D(d.date), T(d.ticker), Q(d.qty), Q(d.blockedQty), T(d.blockers.map((b) => `${es(b.qty, 0)} del ${dmy(b.date)}`).join("; ")), N(d.eur), T([...new Set(rel.map((r) => dmy(r.date)))].join("; ") || "Sin vender"), N(inY), N(d.eur - inY)];
    }) : [[T("Ninguna")]]),
    [],
    title(`Pérdidas aplazadas que siguen pendientes hoy (${dmy(today)})`),
    ["Fecha de la venta", "Ticker", "Acciones", "La bloquean las compradas el", "", "Pérdida pendiente (€)"].map(H),
    ...(pending.length ? pending.map((d) => [D(d.saleDate), T(d.ticker), Q(d.qty), D(d.blockerDate), null, N(d.eur)]) : [[T("Ninguna")]]),
  ];

  // ---- comparación de criterios ----
  const M = [["v2172", "transmision"], ["v2172", "fechas"], ["ajuste", "transmision"], ["ajuste", "fechas"]].map(([method, fx]) => {
    const e = computeFiscal(trades, { ...opts, method, fx }).events.filter((x) => x.year === year);
    const o = sum(e.filter(isOption), (x) => x.eur), t = sum(e.filter((x) => !x.rcm), (x) => x.eur);
    return { method, fx, o, a: t - o, t };
  });
  const compareSheet = [
    title(`Ganancias y pérdidas patrimoniales de ${year} según el criterio`),
    ["Opciones asignadas", "Divisa", "Acciones y ETF (€)", "Opciones (€)", "Total (€)"].map(H),
    ...M.map((m, i) => { const x = i === 0 ? { fontWeight: "bold", backgroundColor: "#E6F4EA" } : {}; return [
      T(m.method === "v2172" ? "DGT V2172-21: la opción tiene su resultado y las acciones van a precio de mercado" : "La prima ajusta el coste o el precio de las acciones (como IBKR)", x),
      T(m.fx === "transmision" ? "Todo al cambio del día de la venta (DGT V1615-25)" : "Cada importe al cambio de su fecha", x), N(m.a, x), N(m.o, x), N(m.t, x)]; }),
    [], [T("La fila verde es la que usa este informe. Las demás sirven para cuadrar con IBKR o con declaraciones de años anteriores.", { columnSpan: 5 })],
  ];

  // ---- puntos a revisar ----
  const notes = [];
  const note = (a, b) => notes.push([B(a), T(b)]);
  if (etcs.length) note(`IMPORTANTE: cómo tributa ${etcs.map(name).join(" y ")}`, `Hay ${es(etcNet)} € de resultado en ETC, que son títulos de deuda y no fondos. Este informe los declara como rendimiento del capital mobiliario (casilla 0031), siguiendo la consulta DGT V0267-25, que trató así un ETC de petróleo. No conocemos una consulta sobre los ETC de oro físico. Xetra-Gold, además, da derecho a recibir el oro, lo que podría apoyar que fuera ganancia patrimonial. El efecto de cada opción está en «Comparar criterios».`);
  note("Criterio de las opciones asignadas", "Se aplica la consulta vinculante DGT V2172-21 a todos los años. Si en declaraciones anteriores la prima se sumó al coste de las acciones, las que seguían en cartera llevarían un coste distinto: conviene revisarlo para no contar nada dos veces.");
  note("Cambio de divisa", `El resultado se calcula en la divisa original y se pasa a euros al cambio del día de la venta o el cierre. Se apoya en la consulta DGT V1615-25, que trata la venta de un inmueble: confirmar que se quiere aplicar a valores. La alternativa está en la hoja «Comparar criterios». Tipos de cambio: ${ratesSource}.`);
  note("Ganancias por cambio de moneda", "No están calculadas. Convertir dólares a euros (o usarlos) puede generar su propia ganancia o pérdida patrimonial. IBKR da una cifra en su informe anual, en el apartado Fórex.");
  note("Titularidad", "Las cifras son de la cuenta entera. Si la cuenta tiene dos titulares y declaran por separado, cada uno declara normalmente su parte.");
  if (retEs || retEx) note("Retenciones sobre dividendos", "La bitácora solo tiene el total anual por divisa, no el de cada dividendo. Las de euros se han tomado como españolas y las de otras divisas como extranjeras. Para el desglose por país hace falta el informe anual de IBKR.");
  if (intPos || intNeg) note("Intereses", "El dato es el neto del año por divisa: mezcla los cobrados con los pagados por usar dinero del bróker. Los cobrados se declaran enteros y los pagados, en principio, no se pueden restar. Sacar los dos importes por separado del informe anual de IBKR.");
  const etps = [...new Set(ev.filter((e) => !isOption(e) && PRODUCT[e.ticker]).map((e) => e.ticker))];
  if (etps.some((t) => !isEtc(t))) note("Fondos y productos cotizados", `${etps.filter((t) => !isEtc(t)).map((t) => `${name(t)}: ${PRODUCT[t]}`).join("; ")}. Hay que confirmar en qué apartado va (acciones negociadas, fondos cotizados u otros elementos patrimoniales).`);
  const end = new Date(Date.UTC(year + 1, 2, 1)).toISOString().slice(0, 10);
  const late = sales.filter((e) => e.grossEur < 0 && e.date >= `${year}-11-01`);
  if (late.length && today < end) note("Informe todavía provisional", `Hubo ventas con pérdidas en noviembre o diciembre (${[...new Set(late.map((e) => e.ticker))].join(", ")}). Si se compran las mismas acciones en los dos meses siguientes a la venta, esa pérdida se aplaza. Volver a descargar el informe a partir del ${dmy(end)}.`);
  note("Modelo 720", "La cuenta está en un bróker extranjero. Si a 31 de diciembre los valores, o el efectivo, superan los 50.000 €, puede haber que presentar el modelo 720 antes del 31 de marzo. Cada bloque se mira por separado y por el total de la cuenta, aunque haya dos titulares.");
  const touched = new Set(ev.map((e) => e.ticker));
  for (const w of res.warnings) {
    if (w.type === "sin_cambio") { const ds = (w.dates || []).filter((d) => d.includes(` ${year}-`)); if (ds.length) note("Falta el tipo de cambio", ds.join(", ")); }
    else if ((w.date && w.date.startsWith(String(year))) || (w.type === "sin_valor_mercado" && touched.has(w.ticker) && w.date?.slice(0, 4) < String(year))) note("Aviso de la bitácora", w.text);
  }
  if (etcs.length) {
    const rcm = divTotal + intPos;
    const row = (label, gp, c, x = {}) => { const [k] = carryForward([{ year, gp, rcm: c }]); return [T(label, x), N(gp, x), N(c, x), N(k.cross, x), N(k.base, x), N(k.pendingAfter, x)]; };
    compareSheet.push([], title(`Según cómo tribute ${etcs.map(name).join(" y ")}`),
      ["Caso", "Ganancias y pérdidas (€)", "Dividendos, intereses y similares (€)", "Pérdidas compensadas, tope 25 % (€)", "Base del ahorro (€)", "Pérdidas para los 4 años siguientes (€)"].map(H),
      row("Como rendimiento del capital mobiliario (así está en este informe)", stockNet + optNet, rcm + etcNet, { fontWeight: "bold", backgroundColor: "#E6F4EA" }),
      row("Como ganancia patrimonial", stockNet + optNet + etcNet, rcm),
      [T("Antes de usar pérdidas pendientes de años anteriores.", { columnSpan: 5 })]);
  }
  const notesSheet = [["Punto", "Qué hay que mirar"].map(H), ...notes];

  // ---- resumen ----
  const line = (concept, amount, where, how) => [T(concept), N(amount), T(where), T(how)];
  const total = stockNet + optNet;
  const [savings] = carryForward([{ year, gp: total, rcm: etcNet + divTotal + intPos }]);
  const summary = [
    title(`Informe fiscal ${year} para la declaración de la renta`),
    [T(`Generado por la bitácora el ${dmy(today)}. Importes en euros. Es un borrador de trabajo para el asesor.`, { columnSpan: 4 })],
    [],
    ["Concepto", "Importe (€)", "Dónde se declara", "Cómo"].map(H),
    line("Acciones y ETF", stockNet, "Base del ahorro. Acciones negociadas: casillas 0326 a 0340. Fondos cotizados: 2224 a 2236", "Por cada empresa, valor de transmisión y de adquisición (hoja «Por empresa»). Solo se marcan como no imputables por recompra de valores homogéneos las pérdidas que sigan aplazadas al acabar el año (hoja «Pérdidas aplazadas»)."),
    line("Opciones", optNet, "Base del ahorro. Otros elementos patrimoniales: casillas 1624 a 1654, con clave 4 en la 1626", "Ganancia o pérdida en la fecha de cierre, vencimiento o asignación (hoja «Opciones»). La regla de los dos meses no se aplica a las opciones."),
    [B("Ganancias y pérdidas patrimoniales", TOT), N(total, TOT), B(" ", TOT), B(" ", TOT)],
    ...(etcs.length ? [line(`Venta de ${etcs.map(name).join(", ")} (ETC)`, etcNet, "Rendimientos del capital mobiliario: casilla 0031", "Valor de transmisión menos valor de adquisición (hoja «ETC»). Ver el primer punto de «Puntos a revisar»: falta que el asesor lo confirme.")] : []),
    line("Dividendos brutos", divTotal, "Rendimientos del capital mobiliario: casilla 0029", "El importe bruto, antes de cualquier retención (hoja «Dividendos»)."),
    line("Intereses con saldo a favor", intPos, "Rendimientos del capital mobiliario: casilla 0027", "Ver «Puntos a revisar»: falta separar cobrados y pagados."),
    [B("Rendimientos del capital mobiliario", TOT), N(etcNet + divTotal + intPos, TOT), B(" ", TOT), B(" ", TOT)],
    line("Pérdidas que compensan esos rendimientos", 0 - savings.cross, "Integración y compensación de la base del ahorro", "Como máximo, el 25 % de los rendimientos del capital mobiliario."),
    [B("Base del ahorro", TOT), N(savings.base, TOT), B(" ", TOT), B("Antes de usar pérdidas pendientes de años anteriores.", { ...TOT, fontWeight: "regular" })],
    line("Pérdidas para los cuatro años siguientes", savings.pendingAfter, "Saldos negativos pendientes de compensar", ""),
    [],
    line("Retenciones en euros (tomadas como españolas)", retEs, "Retenciones del capital mobiliario: casilla 0597", "Se restan de la cuota."),
    line("Retenciones en otras divisas (tomadas como extranjeras)", retEx, "Deducción por doble imposición internacional: casilla 0588", "Con el límite del convenio con cada país (15 % en EE. UU.)."),
    line("Intereses con saldo en contra", intNeg, "En principio no se restan", "Son netos del año: puede haber intereses cobrados dentro que sí hay que declarar."),
    line("Tarifas de la cuenta", fees, "Casilla 0037 solo si son gastos de administración y depósito de valores", "Las suscripciones a datos de mercado y similares no lo son."),
    [],
    [T("Las casillas son las de la Renta 2025. Hacienda puede cambiar los números cada año: comprobarlos con el modelo del ejercicio que toque.", { columnSpan: 4, fontStyle: "italic" })],
    [T(`Operaciones incluidas: ${es(saleRows.length, 0)} ventas de acciones o ETF, ${es(etcRows.length, 0)} de ETC, ${es(options.length, 0)} de opciones y ${es(divs.length, 0)} cobros de dividendos.`, { columnSpan: 4 })],
  ];

  // ---- por empresa (lo que se traslada a Renta Web) ----
  const group = (rows, key) => { const g = {}; for (const x of rows) (g[key(x)] ||= []).push(x); return Object.entries(g).sort((a, b) => a[0].localeCompare(b[0])); };
  const byCompany = [
    title("Acciones y ETF"),
    ["Ticker", "Empresa", "Tipo", "Valor de transmisión (€)", "Valor de adquisición (€)", "Resultado (€)", "Pérdida aplazada (€)", "Aplazadas de antes que computan (€)", "Computa este año (€)"].map(H),
    ...group([...saleRows.map((x) => ({ ...x, t: x.e.ticker })), ...released.map((e) => ({ rel: e, t: e.ticker }))], (x) => x.t).map(([t, xs]) => {
      const s = xs.filter((x) => x.e), rl = sum(xs.filter((x) => x.rel), (x) => x.rel.eur), df = sum(s, (x) => x.e.deferredEur);
      return [T(t), T(name(t)), T(kindOf(t)), N(sum(s, (x) => x.trans)), N(sum(s, (x) => x.acq)), N(sum(s, (x) => x.e.grossEur)), df ? N(df) : null, rl ? N(rl) : null, N(sum(s, (x) => x.e.eur) + rl)];
    }),
    [B("Total", TOT), B(" ", TOT), B(" ", TOT), N(sum(saleRows, (x) => x.trans), TOT), N(sum(saleRows, (x) => x.acq), TOT), N(sum(sales, (e) => e.grossEur), TOT), N(sum(sales, (e) => e.deferredEur), TOT), N(sum(released, (e) => e.eur), TOT), N(stockNet, TOT)],
    [],
    title("Opciones"),
    ["Subyacente", "Nombre", "Operaciones", "Valor de transmisión (€)", "Valor de adquisición (€)", "Resultado (€)"].map(H),
    ...group(options, (e) => e.ticker).map(([t, xs]) => [T(t), T(name(t)), Q(xs.length), N(sum(xs, (e) => conv(e.inNative, e.currency, e.date))), N(sum(xs, (e) => conv(e.outNative + e.commNative, e.currency, e.date))), N(sum(xs, (e) => e.eur))]),
    [B("Total", TOT), B(" ", TOT), { ...Q(options.length), ...TOT }, N(sum(options, (e) => conv(e.inNative, e.currency, e.date)), TOT), N(sum(options, (e) => conv(e.outNative + e.commNative, e.currency, e.date)), TOT), N(optNet, TOT)],
  ];

  const land = { orientation: "landscape" };
  return {
    totals: { base: savings.base, cross: savings.cross, pendingAfter: savings.pendingAfter, etcNet, stockNet, optNet, total, divTotal, retEs, retEx, intPos, intNeg, fees },
    fileName: `informe-fiscal-${year}.xlsx`,
    sheets: [
      { sheet: "Resumen", data: summary, columns: cols(44, 15, 52, 62), ...land },
      { sheet: "Puntos a revisar", data: notesSheet, columns: cols(32, 110), ...land },
      { sheet: "Por empresa", data: byCompany, columns: cols(12, 30, 24, 16, 16, 15, 15, 18, 16), ...land },
      { sheet: "Acciones y ETF", data: stockSheet, columns: cols(12, 9, 26, 18, 16, 10, 40, 8, 15, 15, 14, 11, 15, 15, 14, 16, 14), stickyRowsCount: 1, ...land },
      ...(etcs.length ? [{ sheet: "ETC", data: salesSheet(etcSales, etcReleased, etcRows), columns: cols(12, 9, 26, 18, 16, 10, 40, 8, 15, 15, 14, 11, 15, 15, 14, 16, 14), stickyRowsCount: 1, ...land }] : []),
      { sheet: "Opciones", data: optionSheet, columns: cols(12, 12, 12, 18, 10, 46, 16, 8, 13, 13, 13, 13, 11, 14, 14, 14), stickyRowsCount: 1, ...land },
      { sheet: "Dividendos", data: dividendSheet, columns: cols(13, 10, 32, 8, 14, 12, 14), stickyRowsCount: 1, ...land },
      { sheet: "Retenciones e intereses", data: otherSheet, columns: cols(28, 54, 8, 16, 16, 14), stickyRowsCount: 1, ...land },
      { sheet: "Pérdidas aplazadas", data: deferSheet, columns: cols(18, 10, 16, 24, 34, 18, 26, 18, 22), ...land },
      { sheet: "Comparar criterios", data: compareSheet, columns: cols(58, 46, 22, 24, 18, 22), ...land },
    ],
  };
}

export async function downloadFiscalReport(args) {
  const { default: writeExcelFile } = await import("write-excel-file/universal");
  const { sheets, fileName } = buildFiscalReport(args);
  const blob = await writeExcelFile(sheets).toBlob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = fileName;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
