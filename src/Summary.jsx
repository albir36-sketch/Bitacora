import { useEffect, useState } from "react";
import { LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Legend } from "recharts";
import { supabase } from "./supabaseClient";

// Portada: valor real de la cuenta (saldos de IBKR guardados), ganancias por año y mes, cosas para mirar y experimentos.
const n0 = (v, d = 0) => Number(v).toLocaleString("es-ES", { useGrouping: "always", minimumFractionDigits: d, maximumFractionDigits: d });
const signPct = (v) => (v == null ? "—" : Math.abs(v) < 0.05 ? "0,0%" : `${v >= 0 ? "+" : ""}${n0(v, 1)}%`);
const color = (v) => (v == null ? "var(--muted)" : v >= 0 ? "var(--gain)" : "var(--loss)");
const dmy = (d) => d.split("-").reverse().join("/");
const MONTHS = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
// líneas de efectivo que no son aportaciones tuyas (ya están dentro del valor de la cuenta)
const isAdjustment = (c) => /^(Tarifas de cuenta|Retenciones de impuestos|Intereses netos|Ajustes de comisión|ADJUSTMENT)/i.test(c.notes || "");

export default function Summary({ snapshots, cashTx, dividends, fx, fmt, fmtCur, expiring, movers, onOpen }) {
  const snaps = [...snapshots].map((s) => ({ ...s, v: fx(s.value, s.currency), c: s.cash == null ? null : fx(s.cash, s.currency) })).sort((a, b) => a.date.localeCompare(b.date));
  const flows = cashTx.filter((c) => !isAdjustment(c)).map((c) => ({ date: c.date, amount: fx(c.type === "deposit" ? c.amount : -c.amount, c.currency) }));
  const flowsBetween = (from, to) => flows.filter((f) => f.date > from && f.date <= to);
  const last = snaps[snaps.length - 1];
  const baseBefore = (date) => [...snaps].reverse().find((s) => s.date < date);

  // ganancia = valor final − valor inicial − aportaciones netas; % = Dietz modificado
  function period(start, end) {
    if (!start || !end || end.date <= start.date) return null;
    const fl = flowsBetween(start.date, end.date);
    const contrib = fl.reduce((s, f) => s + f.amount, 0);
    const days = (new Date(end.date) - new Date(start.date)) / 86400000;
    const weighted = fl.reduce((s, f) => s + f.amount * ((new Date(end.date) - new Date(f.date)) / 86400000 / days), 0);
    const gain = end.v - start.v - contrib;
    const base = start.v + weighted;
    return { start, end, contrib, gain, pct: base > 0 ? (gain / base) * 100 : null };
  }

  // para un año entero manda la rentabilidad que calcula IBKR (viene en sus informes); si no está, la estimamos
  const withTwr = (p) => (p && p.end.twr != null ? { ...p, pct: Number(p.end.twr), ibkr: true } : p);

  const year = last?.date.slice(0, 4);
  const month = last?.date.slice(0, 7);
  const thisYear = last ? withTwr(period(baseBefore(`${year}-01-01`), last)) : null;
  const thisMonth = last ? period(baseBefore(`${month}-01`), last) : null;
  const sinceStart = last ? period(snaps[0], last) : null;
  const lastWithCash = [...snaps].reverse().find((s) => s.c != null);

  const lastOf = (prefix) => [...snaps].reverse().find((s) => s.date.startsWith(prefix));
  const years = [...new Set(snaps.map((s) => s.date.slice(0, 4)))].map((y) => {
    const p = withTwr(period(baseBefore(`${y}-01-01`), lastOf(y)));
    const divs = dividends.filter((d) => d.date.startsWith(y)).reduce((s, d) => s + fx(d.amount, d.currency), 0);
    return p && { y, ...p, divs };
  }).filter(Boolean).reverse();
  const months = year ? MONTHS.map((name, i) => {
    const key = `${year}-${String(i + 1).padStart(2, "0")}`;
    const end = lastOf(key);
    const start = baseBefore(`${key}-01`);
    // solo si el saldo de partida es del mes anterior (si faltan meses, no se mezclan)
    if (!end || !start || (new Date(`${key}-01`) - new Date(start.date)) / 86400000 > 10) return null;
    const p = period(start, end);
    const divs = dividends.filter((d) => d.date.startsWith(key)).reduce((s, d) => s + fx(d.amount, d.currency), 0);
    return p && { name, ...p, divs };
  }).filter(Boolean).reverse() : [];

  const chart = snaps.map((s) => ({
    t: new Date(s.date).getTime(),
    valor: Math.round(s.v),
    puesto: Math.round(snaps[0].v + flowsBetween(snaps[0].date, s.date).reduce((a, f) => a + f.amount, 0)),
  }));

  const card = (label, value, sub, col) => (
    <div className="card">
      <div className="card-label">{label}</div>
      <div className="card-value" style={col ? { color: col } : undefined}>{value}</div>
      <div className="card-sub">{sub}</div>
    </div>
  );
  const signed = (v) => `${v >= 0 ? "+" : ""}${fmt(v)}`;

  const periodTable = (rows, first) => (
    <div className="table-wrap summary-table">
      <table>
        <thead><tr><th>{first}</th><th>Aportado / retirado</th><th>Valor al final</th><th>Ganancia</th><th>%</th><th>Dividendos</th></tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.y || r.name}>
              <td style={{ fontWeight: 500 }}>{r.y || r.name}</td>
              <td className="mono">{Math.abs(r.contrib) < 0.01 ? "—" : signed(r.contrib)}</td>
              <td className="mono">{fmt(r.end.v)}</td>
              <td className="mono" style={{ color: color(r.gain) }}>{signed(r.gain)}</td>
              <td className="mono" style={{ color: color(r.pct) }}>{r.y && !r.ibkr && r.pct != null ? "≈ " : ""}{signPct(r.pct)}</td>
              <td className="mono">{r.divs ? fmt(r.divs) : "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );

  if (!last) return <div className="panel"><div className="empty">Aún no hay ningún saldo de la cuenta guardado. Importa un informe de IBKR.</div></div>;

  return (
    <>
      <div className="cards">
        {card("Valor de la cuenta", fmt(last.v), `saldo de IBKR a ${dmy(last.date)}`, "var(--gold)")}
        {card(`Ganancia ${year}`, thisYear ? signed(thisYear.gain) : "—", thisYear ? signPct(thisYear.pct) : "falta el saldo inicial", thisYear && color(thisYear.gain))}
        {card(`Ganancia en ${MONTHS[Number(month.slice(5)) - 1]}`, thisMonth ? signed(thisMonth.gain) : "—", thisMonth ? signPct(thisMonth.pct) : "falta el saldo inicial", thisMonth && color(thisMonth.gain))}
        {card("Sin invertir (liquidez)", lastWithCash ? fmt(lastWithCash.c) : "—", lastWithCash ? `${n0((lastWithCash.c / lastWithCash.v) * 100)}% de la cuenta a ${dmy(lastWithCash.date)}` : "llegará al importar un informe")}
      </div>

      <div className="panel">
        <div className="panel-head">
          <div className="panel-title">Valor de la cuenta y dinero puesto</div>
          {sinceStart && <div className="card-sub">Desde {dmy(snaps[0].date)}: <span style={{ color: color(sinceStart.gain) }}>{signed(sinceStart.gain)}</span></div>}
        </div>
        <ResponsiveContainer width="100%" height={280}>
          <LineChart data={chart} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
            <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" vertical={false} />
            <XAxis dataKey="t" type="number" scale="time" domain={["dataMin", "dataMax"]} tick={{ fill: "#7E8CA6", fontSize: 11 }} tickLine={false} minTickGap={30} tickFormatter={(t) => new Date(t).toLocaleDateString("es-ES", { month: "short", year: "2-digit" })} />
            <YAxis tick={{ fill: "#7E8CA6", fontSize: 11 }} tickLine={false} width={64} tickFormatter={(v) => `${n0(v / 1000)}k`} />
            <Tooltip contentStyle={{ background: "#0E1626", border: "1px solid #20304C", borderRadius: 8, fontSize: 13 }} labelFormatter={(t) => new Date(t).toLocaleDateString("es-ES")} formatter={(v, name) => [fmt(v), name]} />
            <Legend wrapperStyle={{ fontSize: 12 }} />
            <Line name="Valor de la cuenta" type="linear" dataKey="valor" stroke="#E8A33D" strokeWidth={2.5} dot={false} />
            <Line name="Dinero puesto" type="stepAfter" dataKey="puesto" stroke="#7E8CA6" strokeWidth={2} dot={false} />
          </LineChart>
        </ResponsiveContainer>
        <div className="card-sub">"Dinero puesto" parte del valor de la cuenta a {dmy(snaps[0].date)} y suma tus ingresos menos tus retiradas.</div>
      </div>

      <div className="panel">
        <div className="panel-head"><div className="panel-title">Resultados por año</div></div>
        {periodTable(years, "Año")}
        <div className="card-sub" style={{ marginTop: 6 }}>El % de cada año es el que calcula IBKR. Con ≈ (y en los meses) es una estimación de la app.</div>
        {months.length > 0 && (
          <>
            <div className="panel-head" style={{ marginTop: 18 }}><div className="panel-title">Meses de {year}</div></div>
            {periodTable(months, "Mes")}
          </>
        )}
      </div>

      <div className="panel">
        <div className="panel-head"><div className="panel-title">Para mirar</div></div>
        <div className="field-label" style={{ marginBottom: 8 }}>Opciones que vencen en 7 días (o ya vencidas sin cerrar)</div>
        {expiring.length === 0 ? <div className="card-sub" style={{ marginBottom: 14 }}>Ninguna.</div> : (
          <div className="table-wrap summary-table" style={{ marginBottom: 14 }}>
            <table>
              <thead><tr><th>Ticker</th><th>Vence</th><th>Operación</th></tr></thead>
              <tbody>
                {expiring.map((e) => (
                  <tr key={e.id} onClick={() => onOpen("trades")} style={{ cursor: "pointer" }}>
                    <td style={{ fontWeight: 500 }}>{e.ticker}</td>
                    <td className="mono" style={{ color: e.overdue ? "var(--loss)" : "var(--gold)" }}>{dmy(e.expiration)}{e.overdue ? " (vencida)" : ""}</td>
                    <td className="mono" style={{ fontSize: 12 }}>{e.legs}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <div className="field-label" style={{ marginBottom: 8 }}>Posiciones en acciones que más ganan y más pierden (sin vender)</div>
        {movers.length === 0 ? <div className="card-sub">Sin posiciones con precio actual.</div> : (
          <div className="cards">
            {movers.map((m) => (
              <div className="card" key={m.ticker} onClick={() => onOpen("byticker")} style={{ cursor: "pointer" }}>
                <div className="card-label">{m.ticker}</div>
                <div className="card-value" style={{ color: color(m.pnl) }}>{m.pnl >= 0 ? "+" : ""}{fmtCur(m.pnl, m.currency)}</div>
                <div className="card-sub">{signPct(m.pct)}</div>
              </div>
            ))}
          </div>
        )}
      </div>

      <Experiments onOpen={onOpen} />
    </>
  );
}

const PORTFOLIOS = [
  { view: "experiment", name: "Batir índices", p: "experiment" },
  { view: "etf-experiment", name: "ETF", p: "etfexp" },
  { view: "cc-experiment", name: "Covered calls (libro reglas)", p: "ccexp", book: "reglas", value: "value", ops: "ccexp_calls" },
  { view: "options-experiment", name: "Opciones", p: "optexp", ops: "optexp_trades" },
  { view: "dis-experiment", name: "Disruptivas", p: "disexp" },
];
const STUDIES = [
  { view: "intraday-experiment", name: "Intradía", table: "idxexp_trades" },
  { view: "dc-experiment", name: "Doble calendario", table: "dcexp_exits", ops: "dcexp_trades" },
  { view: "ic-experiment", name: "Condor de hierro", table: "icexp_exits", ops: "icexp_trades" },
  { view: "rd-experiment", name: "Riesgo definido", table: "rdexp_exits", ops: "rdexp_trades" },
];

// acierto de una posición cerrada: en opciones vendidas, recomprar por menos de lo cobrado
const won = (p, x) => (p === "ccexp" ? Number(x.exit_debit) < Number(x.premium) : p === "optexp" ? Number(x.exit_debit) < Number(x.credit) : Number(x.exit_price) > Number(x.entry_price));

async function loadPortfolio(e) {
  let q = supabase.from(`${e.p}_snapshots`).select("*").order("date", { ascending: false }).limit(1);
  if (e.book) q = q.eq("book", e.book);
  const opsTable = e.ops || `${e.p}_positions`;
  const [cfg, snap, ops, cap] = await Promise.all([
    supabase.from(`${e.p}_config`).select("*").maybeSingle(),
    q,
    supabase.from(opsTable).select("*"),
    e.p === "optexp" ? supabase.from("optexp_capital").select("amount") : Promise.resolve({ data: [] }),
  ]);
  const c = cfg.data, s = snap.data?.[0], o = ops.data || [];
  const capital = Number(c?.start_capital || 0) + (cap.data || []).reduce((a, x) => a + Number(x.amount), 0);
  const ret = s && capital > 0 ? (Number(s[e.value || "portfolio_value"]) / capital - 1) * 100 : null;
  const spy = s && Number(c?.spy_start) ? (Number(s.spy_price) / Number(c.spy_start) - 1) * 100 : null;
  return { ...e, ret, spy, date: s?.date, open: o.filter((x) => !x.exit_date).length, closed: o.filter((x) => x.exit_date).length, wins: o.filter((x) => x.exit_date && won(e.p, x)).length };
}

async function loadStudy(e) {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase.from(e.table).select("book,pnl").range(from, from + 999);
    if (error || !data) break;
    rows.push(...data);
    if (data.length < 1000) break;
  }
  const ops = e.ops ? (await supabase.from(e.ops).select("id", { count: "exact", head: true })).count : rows.length;
  const books = {};
  rows.forEach((r) => {
    if (r.pnl == null) return;
    const b = books[r.book] || (books[r.book] = { book: r.book, n: 0, pnl: 0, wins: 0 });
    b.n += 1; b.pnl += Number(r.pnl); if (Number(r.pnl) > 0) b.wins += 1;
  });
  // con menos de 5 cierres una variante no se puede comparar
  const best = Object.values(books).filter((b) => b.n >= 5).sort((a, b) => b.pnl - a.pnl)[0];
  return { ...e, ops, books: Object.keys(books).length, best };
}

function Experiments({ onOpen }) {
  const [data, setData] = useState(null);
  useEffect(() => {
    let off = false;
    Promise.all([Promise.all(PORTFOLIOS.map(loadPortfolio)), Promise.all(STUDIES.map(loadStudy))])
      .then(([portfolios, studies]) => { if (!off) setData({ portfolios, studies }); })
      .catch(() => { if (!off) setData({ error: true }); });
    return () => { off = true; };
  }, []);

  return (
    <div className="panel">
      <div className="panel-head"><div className="panel-title">Experimentos</div></div>
      {!data ? <div className="empty">Cargando…</div> : data.error ? <div className="empty">No se han podido cargar los experimentos.</div> : (
        <>
          <div className="table-wrap summary-table">
            <table>
              <thead><tr><th>Cartera</th><th>Abiertas</th><th>Cerradas</th><th>Aciertos</th><th>Resultado</th><th>S&P 500</th><th>Diferencia</th><th>Dato a</th></tr></thead>
              <tbody>
                {data.portfolios.map((e) => (
                  <tr key={e.view} onClick={() => onOpen(e.view)} style={{ cursor: "pointer" }}>
                    <td style={{ fontWeight: 500 }}>{e.name}</td>
                    <td className="mono">{e.open}</td>
                    <td className="mono">{e.closed}</td>
                    <td className="mono">{e.closed ? `${n0((e.wins / e.closed) * 100)}%` : "—"}</td>
                    <td className="mono" style={{ color: color(e.ret) }}>{signPct(e.ret)}</td>
                    <td className="mono">{signPct(e.spy)}</td>
                    <td className="mono" style={{ color: color(e.ret == null || e.spy == null ? null : e.ret - e.spy) }}>{e.ret == null || e.spy == null ? "—" : `${e.ret - e.spy >= 0 ? "+" : ""}${n0(e.ret - e.spy, 1)} pp`}</td>
                    <td className="mono" style={{ fontSize: 12 }}>{e.date ? dmy(e.date) : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="card-sub" style={{ margin: "6px 0 14px" }}>Según el último valor guardado de cada experimento, sin contar dividendos.</div>
          <div className="table-wrap summary-table">
            <table>
              <thead><tr><th>Estudio de opciones sobre índices</th><th>Operaciones</th><th>Variantes</th><th>Mejor variante (5+ cierres)</th><th>Sus aciertos</th><th>Su resultado</th></tr></thead>
              <tbody>
                {data.studies.map((e) => (
                  <tr key={e.view} onClick={() => onOpen(e.view)} style={{ cursor: "pointer" }}>
                    <td style={{ fontWeight: 500 }}>{e.name}</td>
                    <td className="mono">{e.ops}</td>
                    <td className="mono">{e.books}</td>
                    <td className="mono">{e.best ? e.best.book : "—"}</td>
                    <td className="mono">{e.best ? `${n0((e.best.wins / e.best.n) * 100)}% de ${e.best.n}` : "—"}</td>
                    <td className="mono" style={{ color: color(e.best?.pnl) }}>{e.best ? `${e.best.pnl >= 0 ? "+" : ""}${n0(e.best.pnl)} $` : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}
