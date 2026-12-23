import { Fragment, useEffect, useMemo, useState } from "react";
import {
  LineChart, Line, XAxis, YAxis, CartesianGrid,
  Tooltip, ResponsiveContainer, ReferenceLine, Legend,
} from "recharts";
import { RefreshCw, ChevronDown, ChevronRight, Download } from "lucide-react";
import { supabase } from "./supabaseClient";
import { SortTh, sortRows } from "./tableSort";
const fmtDec = (n, d = 2) => Number(n).toLocaleString("es-ES", { useGrouping: "always", minimumFractionDigits: d, maximumFractionDigits: d });

// Experimento "¿podemos batir a los índices?": una cartera TEÓRICA (no son operaciones reales)
// que se compara, acción por acción y en conjunto, contra el S&P 500 (SPY) y el Nasdaq-100 (QQQ).
// Las altas y bajas se registran en la base de datos en cada revisión mensual; esta vista solo
// lee, actualiza precios y guarda una foto diaria para el gráfico.

const FINNHUB_KEY = import.meta.env.VITE_FINNHUB_API_KEY;
const BENCHMARKS = ["SPY", "QQQ"];
const COLORS = { cartera: "#E8A33D", eq: "#E8A33D", spy: "#60A5FA", qqq: "#C084FC" };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Devuelve el último precio y la fecha de mercado (Nueva York) de esa cotización.
async function fetchQuoteFull(ticker) {
  const res = await fetch(`https://finnhub.io/api/v1/quote?symbol=${encodeURIComponent(ticker)}&token=${FINNHUB_KEY}`);
  if (!res.ok) throw new Error(`HTTP ${res.status} al consultar ${ticker}`);
  const data = await res.json();
  if (data.c == null || data.c === 0) throw new Error(`Sin cotización para ${ticker}`);
  let marketDate = null;
  if (data.t) {
    marketDate = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(data.t * 1000));
  }
  return { price: data.c, marketDate };
}

const num = (v) => (v == null ? null : Number(v));
const fmtMoney = (n, digits = 2) =>
  n == null || Number.isNaN(n) ? "—" : `${n.toLocaleString("es-ES", { useGrouping: "always", minimumFractionDigits: digits, maximumFractionDigits: digits })} $`;
const fmtPct = (n, digits = 1) =>
  n == null || Number.isNaN(n) ? "—" : `${n > 0 ? "+" : ""}${n.toLocaleString("es-ES", { useGrouping: "always", minimumFractionDigits: digits, maximumFractionDigits: digits })}%`;
const fmtPts = (n, digits = 1) =>
  n == null || Number.isNaN(n) ? "—" : `${n > 0 ? "+" : ""}${n.toLocaleString("es-ES", { useGrouping: "always", minimumFractionDigits: digits, maximumFractionDigits: digits })} pp`;
const fmtDate = (iso) => {
  if (!iso) return "—";
  const [y, m, d] = String(iso).slice(0, 10).split("-");
  return `${d}/${m}/${y}`;
};
const fmtWeight = (n) => (n == null || Number.isNaN(n) ? "—" : `${n.toLocaleString("es-ES", { useGrouping: "always", minimumFractionDigits: 1, maximumFractionDigits: 1 })}%`);
const signColor = (n) => (n == null || Number.isNaN(n) || n === 0 ? "var(--muted)" : n > 0 ? "var(--gain)" : "var(--loss)");
const pct = (now, base) => (now == null || !base ? null : (now / base - 1) * 100);

// Dividendos por acción de `ticker` con fecha ex-dividendo posterior a `from` y hasta `to` incluido
// (`to` nulo = hasta hoy). Cobra el dividendo quien ya tenía la acción ANTES de la fecha ex-dividendo.
// Las fechas son textos "AAAA-MM-DD", que se comparan bien como texto.
function divsBetween(dividends, ticker, from, to) {
  return dividends.reduce(
    (sum, d) => (d.ticker === ticker && d.ex_date > from && (to == null || d.ex_date <= to) ? sum + Number(d.amount) : sum),
    0
  );
}
// Rentabilidad total: precio más dividendos cobrados, sobre el precio de partida.
const totalRet = (price, divs, base) => (price == null ? null : pct(price + divs, base));

// ---------- exportar a Excel (.xlsx; también se abre en Google Sheets) ----------
// Las cifras van como números de verdad (con su formato), para poder ordenar, filtrar y calcular.
const isoToDate = (iso) => {
  if (!iso) return null;
  const [y, m, d] = String(iso).slice(0, 10).split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d));
};
async function exportToExcel(calc, config, sortedOpen) {
  const { default: writeExcelFile } = await import("write-excel-file/universal");
  const head = (t, extra = {}) => ({ value: t, fontWeight: "bold", backgroundColor: "#E8A33D", align: "center", ...extra });
  const txt = (v) => (v == null || v === "" ? null : { value: String(v), type: String });
  const money = (v) => (v == null || Number.isNaN(v) ? null : { value: v, type: Number, format: "#,##0.00" });
  const pctCell = (v) => (v == null || Number.isNaN(v) ? null : { value: v / 100, type: Number, format: "+0.0%;-0.0%;0.0%" });
  const ppCell = (v, d = 1) => (v == null || Number.isNaN(v) ? null : { value: v, type: Number, format: d === 2 ? '+0.00" pp";-0.00" pp";0.00" pp"' : '+0.0" pp";-0.0" pp";0.0" pp"' });
  const wCell = (v) => (v == null || Number.isNaN(v) ? null : { value: v / 100, type: Number, format: "0.0%" });
  const dateCell = (iso) => (iso ? { value: isoToDate(iso), type: Date, format: "dd/mm/yyyy" } : null);

  const openRows = [
    ["Ticker", "Empresa", "Grupo", "Fecha de entrada", "Peso al entrar", "Peso actual", "Rentabilidad", "S&P 500 (mismo periodo)", "QQQ (mismo periodo)", "Vs S&P 500", "Vs QQQ", "Precio de entrada ($)", "Precio actual ($)", "Dividendos por acción ($)", "Aporta a la cartera", "Motor Aprende a Invertir", "Por qué se eligió"].map((h) => head(h)),
    ...sortedOpen.map((r) => [
      txt(r.ticker), txt(r.name), txt(r.grupo), dateCell(r.entry_date), wCell(num(r.weight_pct)), wCell(r.weightNow),
      pctCell(r.ret), pctCell(r.spyRet), pctCell(r.qqqRet), ppCell(r.vsSpy), ppCell(r.vsQqq),
      money(r.entry), money(r.last), money(r.divs), ppCell(r.contrib, 2), txt(r.motor_bucket), txt(r.thesis),
    ]),
    [{ value: "Liquidez", type: String, fontWeight: "bold" }, null, null, null, null, wCell(calc.cashWeight), null, null, null, null, null, null, null, null, null, null, null],
  ];

  const closedRows = [
    ["Ticker", "Empresa", "Fecha de entrada", "Precio de entrada ($)", "Fecha de salida", "Precio de salida ($)", "Rentabilidad", "Vs S&P 500", "Vs QQQ", "Desde que salió", "Motivo de salida"].map((h) => head(h)),
    ...calc.closedRows.map((r) => [
      txt(r.ticker), txt(r.name), dateCell(r.entry_date), money(r.entry), dateCell(r.exit_date), money(r.ref),
      pctCell(r.ret), ppCell(r.vsSpy), ppCell(r.vsQqq), pctCell(r.afterExit), txt(r.exit_reason),
    ]),
  ];

  const summary = [
    [head("Resumen"), head("Valor")],
    [txt("Desde"), dateCell(config.start_date)],
    [txt("Capital teórico inicial ($)"), money(calc.startCapital)],
    [txt("Valor actual de la cartera ($)"), money(calc.total)],
    [txt("Rentabilidad de la cartera"), pctCell(calc.portRet)],
    [txt("Rentabilidad a partes iguales"), pctCell(calc.eqRet)],
    [txt("Rentabilidad S&P 500"), pctCell(calc.spyRet)],
    [txt("Rentabilidad QQQ"), pctCell(calc.qqqRet)],
    [txt("Liquidez ($)"), money(calc.cash)],
    [txt("Dividendos cobrados ($)"), money(calc.divTotal)],
    [txt("Exportado el"), { value: new Date(), type: Date, format: "dd/mm/yyyy hh:mm" }],
  ];

  const sheets = [
    { data: openRows, sheet: "Posiciones abiertas", columns: [{ width: 9 }, { width: 28 }, { width: 22 }, { width: 14 }, { width: 11 }, { width: 11 }, { width: 13 }, { width: 14 }, { width: 14 }, { width: 12 }, { width: 12 }, { width: 14 }, { width: 14 }, { width: 14 }, { width: 14 }, { width: 18 }, { width: 70 }], stickyRowsCount: 1, stickyColumnsCount: 1 },
  ];
  if (closedRows.length > 1) {
    sheets.push({ data: closedRows, sheet: "Posiciones cerradas", columns: [{ width: 9 }, { width: 28 }, { width: 14 }, { width: 14 }, { width: 14 }, { width: 14 }, { width: 13 }, { width: 12 }, { width: 12 }, { width: 14 }, { width: 60 }], stickyRowsCount: 1, stickyColumnsCount: 1 });
  }
  sheets.push({ data: summary, sheet: "Resumen", columns: [{ width: 32 }, { width: 18 }] });

  const blob = await writeExcelFile(sheets).toBlob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `experimento-batir-indices_${new Date().toISOString().slice(0, 10)}.xlsx`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export default function Experiment({ session }) {
  const userId = session.user.id;
  const [config, setConfig] = useState(null);
  const [positions, setPositions] = useState([]);
  const [prices, setPrices] = useState({}); // { ticker: { price, updated_at } }
  const [snapshots, setSnapshots] = useState([]);
  const [log, setLog] = useState([]);
  const [dividends, setDividends] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [progress, setProgress] = useState("");
  const [sortBy, setSortBy] = useState("peso");
  const [sortClosed, setSortClosed] = useState(null);
  const [hdrSort, setHdrSort] = useState(null); // orden por encabezado de la tabla (sustituye a las pestañas mientras esté activo)
  const [expanded, setExpanded] = useState({});
  const [exporting, setExporting] = useState(false);

  async function loadAll() {
    setLoading(true);
    setError("");
    const [c, p, pr, s, l, dv] = await Promise.all([
      supabase.from("experiment_config").select("*").maybeSingle(),
      supabase.from("experiment_positions").select("*").order("weight_pct", { ascending: false }),
      supabase.from("experiment_prices").select("*"),
      supabase.from("experiment_snapshots").select("*").order("date", { ascending: true }),
      supabase.from("experiment_log").select("*").order("date", { ascending: false }).order("created_at", { ascending: false }),
      supabase.from("experiment_dividends").select("*").order("ex_date", { ascending: true }),
    ]);
    const firstErr = [c, p, pr, s, l, dv].find((r) => r.error);
    if (firstErr) setError(firstErr.error.message);
    setConfig(c.data || null);
    setPositions(p.data || []);
    const map = {};
    (pr.data || []).forEach((r) => { map[r.ticker] = { price: num(r.price), updated_at: r.updated_at }; });
    setPrices(map);
    setSnapshots(s.data || []);
    setLog(l.data || []);
    setDividends(dv.data || []);
    setLoading(false);
  }

  useEffect(() => { loadAll(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [userId]);

  // ---------- cálculos ----------
  const calc = useMemo(() => {
    if (!config) return null;
    const startCapital = num(config.start_capital);
    const spyNow = prices.SPY?.price ?? null;
    const qqqNow = prices.QQQ?.price ?? null;

    const rows = positions.map((p) => {
      const qty = num(p.qty);
      // Cantidad en la versión de control "a partes iguales" (mismas empresas y cambios, mismo importe en cada una).
      const qtyEq = p.qty_eq != null ? num(p.qty_eq) : null;
      const entry = num(p.entry_price);
      const closed = p.exit_date != null;
      const last = prices[p.ticker]?.price ?? null;
      // Precio con el que se mide la posición: el de salida si ya se vendió, el actual si sigue abierta.
      const ref = closed ? num(p.exit_price) : (last ?? entry);
      // Dividendos por acción cobrados mientras se tuvo la posición; los índices, en ese mismo tramo.
      const divs = divsBetween(dividends, p.ticker, p.entry_date, p.exit_date);
      const ret = totalRet(ref, divs, entry);
      const spyRef = closed ? num(p.spy_exit) : spyNow;
      const qqqRef = closed ? num(p.qqq_exit) : qqqNow;
      const spyRet = totalRet(spyRef, divsBetween(dividends, "SPY", p.entry_date, p.exit_date), num(p.spy_entry));
      const qqqRet = totalRet(qqqRef, divsBetween(dividends, "QQQ", p.entry_date, p.exit_date), num(p.qqq_entry));
      return {
        ...p, qty, entry, closed, last, ref, ret, spyRet, qqqRet, divs,
        divCash: qty * divs,
        qtyEq,
        costEq: qtyEq != null ? qtyEq * entry : null,
        valueEq: qtyEq != null ? qtyEq * ref : null,
        divCashEq: qtyEq != null ? qtyEq * divs : null,
        vsSpy: ret != null && spyRet != null ? ret - spyRet : null,
        vsQqq: ret != null && qqqRet != null ? ret - qqqRet : null,
        cost: qty * entry,
        value: qty * ref,
        pnl: qty * (ref - entry + divs),
        // Qué ha hecho la acción DESPUÉS de sacarla (para aprender si acertamos al vender).
        afterExit: closed ? pct(last, num(p.exit_price)) : null,
      };
    });

    const open = rows.filter((r) => !r.closed);
    const closedRows = rows.filter((r) => r.closed);
    // Los dividendos cobrados se quedan en liquidez (no se reinvierten), igual que en los índices.
    const divTotal = rows.reduce((s, r) => s + r.divCash, 0);
    const cash = startCapital - rows.reduce((s, r) => s + r.cost, 0) + closedRows.reduce((s, r) => s + r.value, 0) + divTotal;
    const invested = open.reduce((s, r) => s + r.value, 0);
    const total = cash + invested;
    open.forEach((r) => { r.weightNow = total ? (r.value / total) * 100 : null; });
    rows.forEach((r) => { r.contrib = startCapital ? (r.pnl / startCapital) * 100 : null; });

    const portRet = pct(total, startCapital);

    // Versión a partes iguales: misma cuenta que la principal, con qty_eq en vez de qty.
    const hasEq = rows.length > 0 && rows.every((r) => r.qtyEq != null);
    let totalEq = null;
    if (hasEq) {
      const cashEq = startCapital - rows.reduce((s, r) => s + r.costEq, 0)
        + closedRows.reduce((s, r) => s + r.valueEq, 0) + rows.reduce((s, r) => s + r.divCashEq, 0);
      totalEq = cashEq + open.reduce((s, r) => s + r.valueEq, 0);
    }
    const eqRet = totalEq != null ? pct(totalEq, startCapital) : null;
    const spyRet = totalRet(spyNow, divsBetween(dividends, "SPY", config.start_date, null), num(config.spy_start));
    const qqqRet = totalRet(qqqNow, divsBetween(dividends, "QQQ", config.start_date, null), num(config.qqq_start));
    const comparable = open.filter((r) => r.vsSpy != null);

    const stamps = Object.values(prices).map((x) => x.updated_at).filter(Boolean).sort();
    return {
      startCapital, cash, invested, total, portRet, spyRet, qqqRet, open, closedRows, divTotal, totalEq, eqRet,
      cashWeight: total ? (cash / total) * 100 : null,
      beatSpy: comparable.filter((r) => r.vsSpy > 0).length,
      beatQqq: comparable.filter((r) => r.vsQqq > 0).length,
      nComparable: comparable.length,
      lastUpdate: stamps.length ? stamps[stamps.length - 1] : null,
    };
  }, [config, positions, prices, dividends]);

  const chartData = useMemo(() => {
    if (!config || snapshots.length === 0) return [];
    const cap = num(config.start_capital), spy0 = num(config.spy_start), qqq0 = num(config.qqq_start);
    // La foto guardada es el valor SIN dividendos; aquí se suman los cobrados hasta cada fecha. Así un
    // dividendo anotado más tarde (en la revisión mensual) corrige también los puntos antiguos.
    const divCashUpTo = (date, field) => positions.reduce((sum, p) => {
      const to = p.exit_date != null && p.exit_date < date ? p.exit_date : date;
      return sum + num(p[field] ?? 0) * divsBetween(dividends, p.ticker, p.entry_date, to);
    }, 0);
    return snapshots.map((s) => ({
      date: fmtDate(s.date),
      cartera: ((num(s.portfolio_value) + divCashUpTo(s.date, "qty")) / cap) * 100,
      eq: s.portfolio_value_eq != null ? ((num(s.portfolio_value_eq) + divCashUpTo(s.date, "qty_eq")) / cap) * 100 : null,
      spy: ((num(s.spy_price) + divsBetween(dividends, "SPY", config.start_date, s.date)) / spy0) * 100,
      qqq: ((num(s.qqq_price) + divsBetween(dividends, "QQQ", config.start_date, s.date)) / qqq0) * 100,
    }));
  }, [config, snapshots, positions, dividends]);

  const sortedOpen = useMemo(() => {
    if (!calc) return [];
    if (hdrSort) {
      return sortRows(calc.open, hdrSort, { ticker: (r) => r.ticker, weight: (r) => r.weightNow, ret: (r) => r.ret, vsSpy: (r) => r.vsSpy, vsQqq: (r) => r.vsQqq, entry: (r) => r.entry, last: (r) => r.last, contrib: (r) => r.contrib });
    }
    const arr = [...calc.open];
    if (sortBy === "rent") arr.sort((a, b) => (b.ret ?? -1e9) - (a.ret ?? -1e9));
    else if (sortBy === "vs") arr.sort((a, b) => (b.vsSpy ?? -1e9) - (a.vsSpy ?? -1e9));
    else arr.sort((a, b) => (b.weightNow ?? 0) - (a.weightNow ?? 0));
    return arr;
  }, [calc, sortBy, hdrSort]);

  // ---------- actualizar precios + guardar la foto del día ----------
  async function refresh() {
    if (!FINNHUB_KEY) { setError("Para actualizar precios falta configurar VITE_FINNHUB_API_KEY en Vercel."); return; }
    if (!config) return;
    setRefreshing(true);
    setError("");
    const tickers = [...new Set([...positions.map((p) => p.ticker), ...BENCHMARKS])];
    const next = { ...prices };
    const failed = [];
    let marketDate = null;
    for (let i = 0; i < tickers.length; i++) {
      const tk = tickers[i];
      setProgress(`${i + 1}/${tickers.length} · ${tk}`);
      try {
        const q = await fetchQuoteFull(tk);
        next[tk] = { price: q.price, updated_at: new Date().toISOString() };
        if (tk === "SPY" && q.marketDate) marketDate = q.marketDate;
      } catch (e) {
        failed.push(tk);
      }
      await sleep(120); // margen para el límite de peticiones de Finnhub
    }
    const upserts = tickers.filter((tk) => !failed.includes(tk)).map((tk) => ({ user_id: userId, ticker: tk, price: next[tk].price, updated_at: next[tk].updated_at }));
    if (upserts.length) {
      const { error: err } = await supabase.from("experiment_prices").upsert(upserts, { onConflict: "user_id,ticker" });
      if (err) setError(err.message);
    }
    setPrices(next);

    // Foto del día (una por fecha de mercado) para el gráfico de evolución. Solo si tenemos los dos
    // índices y TODAS las posiciones abiertas con precio fresco, para no guardar un valor a medias.
    const openTickers = positions.filter((p) => p.exit_date == null).map((p) => p.ticker);
    const complete = !failed.includes("SPY") && !failed.includes("QQQ") && openTickers.every((tk) => !failed.includes(tk));
    if (complete && marketDate) {
      // Se guarda el valor SIN dividendos; el gráfico los suma al dibujar (ver chartData).
      const cap = num(config.start_capital);
      // Valor sin dividendos de una cartera con las cantidades del campo indicado (qty o qty_eq).
      const valueWith = (field) => {
        let cash = cap, invested = 0;
        for (const p of positions) {
          if (p[field] == null) return null;
          const qty = num(p[field]);
          cash -= qty * num(p.entry_price);
          if (p.exit_date != null) cash += qty * num(p.exit_price);
          else invested += qty * next[p.ticker].price;
        }
        return cash + invested;
      };
      const row = { user_id: userId, date: marketDate, portfolio_value: valueWith("qty"), portfolio_value_eq: valueWith("qty_eq"), spy_price: next.SPY.price, qqq_price: next.QQQ.price };
      const { data: saved, error: err } = await supabase.from("experiment_snapshots").upsert(row, { onConflict: "user_id,date" }).select().single();
      if (err) setError(err.message);
      else setSnapshots((prev) => [...prev.filter((s) => s.date !== saved.date), saved].sort((a, b) => (a.date < b.date ? -1 : 1)));
    }
    if (failed.length) setError(`No se pudo actualizar: ${failed.join(", ")}. El resto sí; la foto del día no se guarda hasta que estén todos.`);
    setProgress("");
    setRefreshing(false);
  }

  if (loading) return <div className="panel"><div className="empty">Cargando experimento…</div></div>;
  if (!config || !calc) {
    return (
      <div className="panel">
        {error && <div className="error-banner" style={{ marginBottom: 12 }}>{error}</div>}
        <div className="empty">Todavía no hay ningún experimento configurado.</div>
      </div>
    );
  }

  const advSpy = calc.portRet != null && calc.spyRet != null ? calc.portRet - calc.spyRet : null;
  const advQqq = calc.portRet != null && calc.qqqRet != null ? calc.portRet - calc.qqqRet : null;
  // Lo que aportan (o restan) mis pesos frente a repartir a partes iguales.
  const advEq = calc.portRet != null && calc.eqRet != null ? calc.portRet - calc.eqRet : null;
  const th = { textAlign: "right" };
  const td = { textAlign: "right", fontFamily: "'IBM Plex Mono', monospace", whiteSpace: "nowrap" };
  // Los textos largos dentro de la tabla se quedan pegados a la izquierda y se ajustan al ancho de
  // la pantalla, aunque la tabla sea más ancha y tenga desplazamiento horizontal (móvil).
  const noteBox = { position: "sticky", left: 0, maxWidth: "min(760px, calc(100vw - 80px))", whiteSpace: "normal" };

  return (
    <>
      {error && <div className="error-banner">{error}</div>}

      <div className="panel" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 10 }}>
        <div>
          <div className="eyebrow">EXPERIMENTO · CARTERA TEÓRICA</div>
          <div className="h1">¿Podemos batir a los índices?</div>
          <div className="card-sub" style={{ marginTop: 4 }}>
            Desde el {fmtDate(config.start_date)} con {fmtMoney(calc.startCapital, 0)} teóricos · con dividendos (sin reinvertir) y sin comisiones, igual que los índices
          </div>
        </div>
        <div style={{ textAlign: "right" }}>
          <button className="btn btn-gold" onClick={refresh} disabled={refreshing}>
            <RefreshCw size={15} /> {refreshing ? `Actualizando ${progress}` : "Actualizar precios"}
          </button>
          <div className="card-sub" style={{ marginTop: 6 }}>
            {calc.lastUpdate ? `Precios del ${new Date(calc.lastUpdate).toLocaleString("es-ES", { dateStyle: "short", timeStyle: "short" })}` : "Sin precios todavía"}
          </div>
        </div>
      </div>

      <div className="cards">
        <div className="card">
          <div className="card-label">Cartera</div>
          <div className="card-value big" style={{ color: signColor(calc.portRet) }}>{fmtPct(calc.portRet, 2)}</div>
          <div className="card-sub">{fmtMoney(calc.total)} · dividendos cobrados {fmtMoney(calc.divTotal)}</div>
        </div>
        <div className="card">
          <div className="card-label">S&P 500 (SPY)</div>
          <div className="card-value big" style={{ color: signColor(calc.spyRet) }}>{fmtPct(calc.spyRet, 2)}</div>
          <div className="card-sub">ventaja de la cartera: <span style={{ color: signColor(advSpy) }}>{fmtPts(advSpy, 2)}</span></div>
        </div>
        <div className="card">
          <div className="card-label">Nasdaq-100 (QQQ)</div>
          <div className="card-value big" style={{ color: signColor(calc.qqqRet) }}>{fmtPct(calc.qqqRet, 2)}</div>
          <div className="card-sub">ventaja de la cartera: <span style={{ color: signColor(advQqq) }}>{fmtPts(advQqq, 2)}</span></div>
        </div>
        <div className="card">
          <div className="card-label">A partes iguales</div>
          <div className="card-value big" style={{ color: signColor(calc.eqRet) }}>{fmtPct(calc.eqRet, 2)}</div>
          <div className="card-sub">mis pesos aportan: <span style={{ color: signColor(advEq) }}>{fmtPts(advEq, 2)}</span></div>
        </div>
      </div>

      <div className="panel">
        <div className="panel-head">
          <div className="panel-title">Evolución (base 100 el día de inicio)</div>
        </div>
        {chartData.length < 2 ? (
          <div className="empty">El gráfico aparecerá cuando haya al menos dos días con precios. Pulsa «Actualizar precios» cada vez que entres y se irá dibujando.</div>
        ) : (
          <ResponsiveContainer width="100%" height={340}>
            <LineChart data={chartData} margin={{ top: 8, right: 28, left: 0, bottom: 0 }}>
              <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" vertical={false} />
              <XAxis dataKey="date" tick={{ fill: "#7E8CA6", fontSize: 11 }} axisLine={{ stroke: "#20304C" }} tickLine={false} minTickGap={40} />
              <YAxis domain={["auto", "auto"]} tick={{ fill: "#7E8CA6", fontSize: 12 }} axisLine={{ stroke: "#20304C" }} tickLine={false} width={48} tickFormatter={(v) => fmtDec(v, 0)} />
              <ReferenceLine y={100} stroke="#20304C" />
              <Tooltip
                contentStyle={{ background: "#0E1626", border: "1px solid #20304C", borderRadius: 8, fontSize: 13, padding: "8px 12px" }}
                labelStyle={{ color: "var(--gold)", fontFamily: "'IBM Plex Mono', monospace", marginBottom: 4 }}
                formatter={(v, name) => [`${fmtDec(v, 2)} (${fmtPct(v - 100, 2)})`, name]}
              />
              <Legend wrapperStyle={{ fontSize: 12, color: "var(--muted)" }} />
              <Line type="linear" name="A partes iguales" dataKey="eq" stroke={COLORS.eq} strokeWidth={1.5} strokeDasharray="5 4" dot={false} isAnimationActive={false} connectNulls />
              <Line type="linear" name="Cartera" dataKey="cartera" stroke={COLORS.cartera} strokeWidth={2.5} dot={chartData.length < 15} activeDot={{ r: 5 }} isAnimationActive={false} />
              <Line type="linear" name="S&P 500" dataKey="spy" stroke={COLORS.spy} strokeWidth={2} dot={chartData.length < 15} isAnimationActive={false} />
              <Line type="linear" name="QQQ" dataKey="qqq" stroke={COLORS.qqq} strokeWidth={2} dot={chartData.length < 15} isAnimationActive={false} />
            </LineChart>
          </ResponsiveContainer>
        )}
      </div>

      <div className="panel">
        <div className="panel-head" style={{ flexWrap: "wrap", gap: 8 }}>
          <div>
            <div className="panel-title">Posiciones abiertas ({calc.open.length})</div>
            <div className="card-sub">Baten al S&P 500: {calc.beatSpy} de {calc.nComparable} · al QQQ: {calc.beatQqq} de {calc.nComparable}</div>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <button
              className="btn btn-ghost"
              style={{ padding: "6px 12px", fontSize: 13 }}
              disabled={exporting}
              title="Descargar las posiciones abiertas y cerradas en un archivo Excel (.xlsx), que también se abre en Google Sheets"
              onClick={async () => {
                setExporting(true);
                try { await exportToExcel(calc, config, sortedOpen); } catch (e) { setError("No se pudo crear el Excel: " + (e.message || e)); }
                setExporting(false);
              }}
            >
              <Download size={14} /> {exporting ? "Preparando…" : "Descargar Excel"}
            </button>
            <div className="tabs">
              {[["peso", "Peso"], ["rent", "Rentabilidad"], ["vs", "Vs S&P 500"]].map(([k, label]) => (
                <button key={k} className={`tab ${sortBy === k ? "active" : ""}`} onClick={() => { setSortBy(k); setHdrSort(null); }}>{label}</button>
              ))}
            </div>
          </div>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <SortTh label="Empresa" k="ticker" text sort={hdrSort} setSort={setHdrSort} />
                <SortTh label="Peso" k="weight" sort={hdrSort} setSort={setHdrSort} style={th} />
                <SortTh label="Rent." k="ret" sort={hdrSort} setSort={setHdrSort} style={th} />
                <SortTh label="Vs S&P 500" k="vsSpy" sort={hdrSort} setSort={setHdrSort} style={th} />
                <SortTh label="Vs QQQ" k="vsQqq" sort={hdrSort} setSort={setHdrSort} style={th} />
                <SortTh label="Entrada" k="entry" sort={hdrSort} setSort={setHdrSort} style={th} />
                <SortTh label="Actual" k="last" sort={hdrSort} setSort={setHdrSort} style={th} />
                <SortTh label="Aporta" k="contrib" sort={hdrSort} setSort={setHdrSort} style={th} />
              </tr>
            </thead>
            <tbody>
              {sortedOpen.map((r) => (
                <Fragment key={r.id}>
                  <tr onClick={() => setExpanded((e) => ({ ...e, [r.id]: !e[r.id] }))} style={{ cursor: "pointer" }}>
                    <td>
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                        {expanded[r.id] ? <ChevronDown size={14} color="var(--muted)" /> : <ChevronRight size={14} color="var(--muted)" />}
                        <span className="mono" style={{ fontWeight: 600 }}>{r.ticker}</span>
                        <span style={{ color: "var(--muted)", fontSize: 13 }}>{r.name}</span>
                      </span>
                    </td>
                    <td style={td}>{fmtWeight(r.weightNow)}</td>
                    <td style={{ ...td, color: signColor(r.ret) }}>{fmtPct(r.ret)}</td>
                    <td style={{ ...td, color: signColor(r.vsSpy) }}>{fmtPts(r.vsSpy)}</td>
                    <td style={{ ...td, color: signColor(r.vsQqq) }}>{fmtPts(r.vsQqq)}</td>
                    <td style={td}>{fmtMoney(r.entry)}</td>
                    <td style={td}>{fmtMoney(r.last)}</td>
                    <td style={{ ...td, color: signColor(r.contrib) }}>{fmtPts(r.contrib, 2)}</td>
                  </tr>
                  {expanded[r.id] && (
                    <tr>
                      <td colSpan={8} style={{ borderTop: "none", paddingTop: 0, color: "var(--muted)", fontSize: 13, lineHeight: 1.5 }}>
                        <div style={{ ...noteBox, padding: "4px 0 6px 20px" }}>
                          <div style={{ color: "var(--text)" }}>{r.thesis}</div>
                          <div style={{ marginTop: 4 }}>
                            Entró el {fmtDate(r.entry_date)} con un {num(r.weight_pct)}% · {r.grupo}
                            {r.motor_bucket ? ` · Motor Aprende a Invertir: ${r.motor_bucket}` : ""}
                            {r.divs > 0 ? ` · Dividendos cobrados: ${fmtMoney(r.divs)} por acción` : ""}
                          </div>
                        </div>
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
              <tr>
                <td style={{ color: "var(--muted)", paddingLeft: 20 }}>Liquidez · <span className="mono">{fmtMoney(calc.cash)}</span></td>
                <td style={td}>{fmtWeight(calc.cashWeight)}</td>
                <td colSpan={6} />
              </tr>
            </tbody>
          </table>
        </div>
        <div className="card-sub" style={{ marginTop: 10 }}>
          La rentabilidad incluye los dividendos cobrados. «Vs S&P 500» y «Vs QQQ» comparan cada acción con el índice (también con sus dividendos) desde su propia fecha de entrada, en puntos porcentuales (pp). «Aporta» es lo que esa posición suma o resta a la rentabilidad de la cartera. Pulsa una fila para ver por qué se eligió.
        </div>
      </div>

      {calc.closedRows.length > 0 && (
        <div className="panel">
          <div className="panel-head"><div className="panel-title">Posiciones cerradas ({calc.closedRows.length})</div></div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <SortTh label="Empresa" k="ticker" text sort={sortClosed} setSort={setSortClosed} />
                  <SortTh label="Entrada" k="entry_date" sort={sortClosed} setSort={setSortClosed} style={th} />
                  <SortTh label="Salida" k="exit_date" sort={sortClosed} setSort={setSortClosed} style={th} />
                  <SortTh label="Rent." k="ret" sort={sortClosed} setSort={setSortClosed} style={th} />
                  <SortTh label="Vs S&P 500" k="vsSpy" sort={sortClosed} setSort={setSortClosed} style={th} />
                  <SortTh label="Vs QQQ" k="vsQqq" sort={sortClosed} setSort={setSortClosed} style={th} />
                  <SortTh label="Desde que salió" k="afterExit" sort={sortClosed} setSort={setSortClosed} style={th} />
                </tr>
              </thead>
              <tbody>
                {sortRows(calc.closedRows, sortClosed).map((r) => (
                  <Fragment key={r.id}>
                    <tr>
                      <td><span className="mono" style={{ fontWeight: 600 }}>{r.ticker}</span> <span style={{ color: "var(--muted)", fontSize: 13 }}>{r.name}</span></td>
                      <td style={td}>{fmtDate(r.entry_date)} · {fmtMoney(r.entry)}</td>
                      <td style={td}>{fmtDate(r.exit_date)} · {fmtMoney(r.ref)}</td>
                      <td style={{ ...td, color: signColor(r.ret) }}>{fmtPct(r.ret)}</td>
                      <td style={{ ...td, color: signColor(r.vsSpy) }}>{fmtPts(r.vsSpy)}</td>
                      <td style={{ ...td, color: signColor(r.vsQqq) }}>{fmtPts(r.vsQqq)}</td>
                      <td style={{ ...td, color: signColor(r.afterExit) }}>{fmtPct(r.afterExit)}</td>
                    </tr>
                    {r.exit_reason && (
                      <tr><td colSpan={7} style={{ borderTop: "none", paddingTop: 0, color: "var(--muted)", fontSize: 13 }}><div style={noteBox}>Motivo de salida: {r.exit_reason}</div></td></tr>
                    )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
          <div className="card-sub" style={{ marginTop: 10 }}>«Desde que salió» muestra lo que ha hecho la acción después de quitarla: si sube mucho, nos equivocamos al vender.</div>
        </div>
      )}

      <div className="panel">
        <div className="panel-head"><div className="panel-title">Diario de decisiones</div></div>
        {log.length === 0 ? <div className="empty">Sin anotaciones todavía</div> : (
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            {log.map((e) => (
              <div key={e.id} style={{ borderLeft: "2px solid var(--border)", paddingLeft: 12 }}>
                <div className="mono" style={{ fontSize: 12, color: "var(--gold)" }}>
                  {fmtDate(e.date)} · {String(e.kind).toUpperCase()}{e.ticker ? ` · ${e.ticker}` : ""}
                </div>
                <div style={{ fontSize: 14, lineHeight: 1.5, marginTop: 2 }}>{e.note}</div>
              </div>
            ))}
          </div>
        )}
      </div>
    </>
  );
}
