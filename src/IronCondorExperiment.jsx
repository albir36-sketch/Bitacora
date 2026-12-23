import { useEffect, useMemo, useState } from "react";
import {
  LineChart, Line, XAxis, YAxis, CartesianGrid,
  Tooltip, ResponsiveContainer, ReferenceLine,
} from "recharts";
import { supabase } from "./supabaseClient";
import { SortTh, sortRows } from "./tableSort";

// Experimento EN VIVO de iron condor en SPX (cartera TEÓRICA, desde el 7-dic-2026). Idea de Rafa (6-dic-2026).
// A) Semanal: mismas vendidas que el doble calendario (delta 0,20), alas de 15; tandas lunes mediodía, lunes cierre y martes.
// B) Diario 0DTE: vendidas 25 puntos por fuera del Put Wall / Call Wall de la toma de las 14 h, alas de 20.
// Tablas icexp_trades, icexp_marks, icexp_exits. credit y value_exit por acción (×100 = $); pnl y max_loss en $ con comisiones.

const num = (v) => (v == null ? null : Number(v));
const fmtMoney = (n, digits = 0) =>
  n == null || Number.isNaN(n) ? "—" : `${n.toLocaleString("es-ES", { useGrouping: "always", minimumFractionDigits: digits, maximumFractionDigits: digits })} $`;
const fmtSigned = (n, digits = 0) => (n == null || Number.isNaN(n) ? "—" : `${n > 0 ? "+" : ""}${fmtMoney(n, digits)}`);
const fmtNum = (n, digits = 2) =>
  n == null || Number.isNaN(n) ? "—" : n.toLocaleString("es-ES", { useGrouping: "always", minimumFractionDigits: digits, maximumFractionDigits: digits });
const fmtDate = (iso) => {
  if (!iso) return "—";
  const [y, m, d] = String(iso).slice(0, 10).split("-");
  return `${d}/${m}/${y}`;
};
const fmtNY = (ts) =>
  !ts ? "—" : new Date(ts).toLocaleString("es-ES", { timeZone: "America/New_York", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) + " NY";
const fmtNYTime = (ts) =>
  !ts ? "—" : new Date(ts).toLocaleTimeString("es-ES", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit" });
const signColor = (n) => (n == null || Number.isNaN(n) || n === 0 ? "var(--muted)" : n > 0 ? "var(--gain)" : "var(--loss)");
const strikesText = (t) =>
  `${fmtNum(num(t.put_long), 0)}/${fmtNum(num(t.put_short), 0)}P · ${fmtNum(num(t.call_short), 0)}/${fmtNum(num(t.call_long), 0)}C`;

const WEEKLY_BOOKS = [
  ["viernes", "Hasta el viernes"],
  ["toque_strike", "Toque de vendida"],
  ["pct_25", "Objetivo 25 %"],
  ["pct_50", "Objetivo 50 %"],
  ["stop_2x", "Stop 2× crédito"],
];
const DAILY_BOOKS = [
  ["vencimiento", "Al vencimiento"],
  ["toque_muro", "Toque de muro"],
  ["pct_25", "Objetivo 25 %"],
  ["pct_50", "Objetivo 50 %"],
  ["stop_2x", "Stop 2× crédito"],
  ["tp_100", "Take profit 100 $"],
  ["muros", "Cambio de muros"],
  ["muros_flujo", "Muros o flujo"],
];
const ORIGINS = {
  lunes_mediodia: "Lunes mediodía",
  lunes_cierre: "Lunes cierre",
  martes: "Martes",
  manana_sim: "Mañana · simétrico (±25)",
  manana_asim: "Mañana · asimétrico (25/15)",
  manana_em: "Mañana · movimiento esperado",
  diario_14: "Tarde · simétrico (±25)",
  diario_14_asim: "Tarde · asimétrico (25/15)",
};
const REASONS = {
  viernes: "viernes",
  toque_strike: "toque de vendida",
  objetivo_25: "objetivo 25 %",
  objetivo_50: "objetivo 50 %",
  stop_2x: "stop 2×",
  vencimiento: "vencimiento",
  vencimiento_tarde: "vencimiento",
  toque_muro: "toque de muro",
  muro_movido: "muro movido",
  tp_100: "take profit 100 $",
  flujo: "flujo",
};

const SUBTABS = [["resumen", "Resumen"], ["semanal", "Semanal"], ["diario", "Diario 0DTE"], ["reglas", "Reglas"]];

const SCHEDULE = [
  ["Diario de mañana: entrada", "16:46", "10:46"],
  ["Semanal: revisión", "16:46", "10:46"],
  ["Semanal: entrada lunes mediodía y martes", "17:46", "11:46"],
  ["Diario de mañana: revisiones", "17:46 · 18:46 · 19:46", "11:46 · 12:46 · 13:46"],
  ["Semanal: revisión", "19:46", "13:46"],
  ["Diario de tarde: entrada (y revisión del de mañana)", "20:11", "14:11"],
  ["Diarios: revisiones", "20:41 · 21:11 · 21:41", "14:41 · 15:11 · 15:41"],
  ["Semanal: revisión, entrada lunes cierre y cierre del viernes", "21:49", "15:49"],
  ["Vencimiento del 0DTE", "22:00", "16:00"],
  ["Liquidación y resumen del día", "22:33", "16:33"],
];

const RULES = [
  ["Qué se prueba", "Idea de Rafa (6-dic-2026), tras sus pruebas en OptionStrat: si el iron condor funciona mejor que el doble calendario con los mismos strikes, y si un condor diario apoyado en los muros de gamma da una ventaja mecánica."],
  ["Cartera", "Teórica, con precios reales de IBKR y sin órdenes. Empieza el 7-dic-2026. Precio realista: ventas a medio − ¼ de la horquilla y compras a medio + ¼. Comisiones de 1,5 $ por pata y lado (6 $ al abrir y 6 $ más si se cierra antes del vencimiento)."],
  ["Semanal", "Vendidas a delta ≈ 0,20 con vencimiento el viernes y alas de 15 puntos. Tres tandas: lunes a mediodía (17:46 España) y lunes al cierre (21:49) con los MISMOS strikes que el doble calendario de esa tanda, y martes a mediodía (17:46) con strikes propios, como tus pruebas. Revisiones a las 16:46, 19:46 y 21:49 de España; todo se cierra el viernes a las 21:49."],
  ["Libros semanales", "Hasta el viernes · Toque de vendida (se cierra en la revisión en que el precio ha tocado un strike vendido, gane o pierda) · Objetivo 25 % y 50 % del crédito · Stop cuando cerrar cueste 2× el crédito."],
  ["Diario de mañana", "Entrada a las 16:46 de España (1 h 16 min después de la apertura) con los muros de la toma de la mañana. Tres variantes: simétrica (vendidas 25 puntos por fuera del Put Wall y del Call Wall), asimétrica (15/25 según la gamma, como la de tarde) y por movimiento esperado (vendidas a ± el movimiento esperado hasta el cierre). Alas de 20. Revisiones a las 17:46, 18:46, 19:46, 20:11, 20:41, 21:11 y 21:41."],
  ["Diario de tarde", "Entrada a las 20:11 de España con los muros de la toma de las 20:01. Simétrica: put en Put Wall − 25 y call en Call Wall + 25 (margen por fuera, decisión de Rafa). Asimétrica: con gamma positiva put − 15 y call + 25; con gamma negativa al revés (idea de Rafa para cobrar más prima). Alas de 20. Revisiones a las 20:41, 21:11 y 21:41."],
  ["Libros diarios", "Al vencimiento · Toque de muro (el precio llega al Put Wall o al Call Wall de la entrada) · Objetivo 25 % y 50 % · Stop 2× · Take profit de 100 $ netos (se mira también con las velas de 5 minutos de las patas entre revisiones) · Cambio de muros (un muro se acerca al precio respecto a la entrada) · Muros o flujo (lo anterior, o si desde la revisión anterior se negocia ≥ 70 % del volumen por encima o por debajo del precio, como mirar el Mapa de Intervalos)."],
  ["El MVS", "Se registra en cada revisión pero no es regla de salida: Rafa observó que cambia muy a menudo y luego se estabiliza; los muros cuestan más de mover."],
  ["Cambio de hora", "Las horas de España son las de invierno (6 horas más que Nueva York). En marzo y en octubre-noviembre hay 2-3 semanas en que la diferencia es de 5 horas, porque EE. UU. y Europa cambian la hora en fechas distintas: esas semanas todo pasa una hora antes en España."],
  ["Ojo con la comparación", "El doble calendario gana cuando el precio va hacia un strike y pierde si se queda en el centro; el iron condor es justo al revés. Cada uno ganará en un tipo de semana distinto."],
];

// ---------- diagrama de ejemplo ----------
const Nc = (x) => {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = 0.3989423 * Math.exp((-x * x) / 2);
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return x > 0 ? 1 - p : p;
};
const bs = (S, K, T, v, right) => {
  if (T <= 0) return right === "C" ? Math.max(0, S - K) : Math.max(0, K - S);
  const d1 = (Math.log(S / K) + 0.5 * v * v * T) / (v * Math.sqrt(T));
  const d2 = d1 - v * Math.sqrt(T);
  return right === "C" ? S * Nc(d1) - K * Nc(d2) : K * Nc(-d2) - S * Nc(-d1);
};
function Payoff({ ps, cs, wing, T, label, range }) {
  const S0 = 7500, iv = 0.14;
  const legs = [["P", ps - wing, 1], ["P", ps, -1], ["C", cs, -1], ["C", cs + wing, 1]];
  const credit = -legs.reduce((s, [r, k, q]) => s + q * bs(S0, k, T, iv, r), 0);
  const data = [];
  for (let S = S0 - range; S <= S0 + range; S += 5) {
    const v = legs.reduce((s, [r, k, q]) => s + q * bs(S, k, 0, iv, r), 0);
    data.push({ S, pnl: Math.round((credit + v) * 100) });
  }
  return (
    <div className="panel">
      <div className="panel-head"><div className="panel-title">Cómo gana y cómo pierde</div></div>
      <div className="card-sub" style={{ marginBottom: 8 }}>
        {label} Crédito aproximado {fmtMoney(credit * 100)}; ganancia máxima = el crédito si el SPX acaba entre las vendidas; pérdida máxima ≈ {fmtMoney((wing - credit) * 100)} si pasa un ala.
      </div>
      <div style={{ width: "100%", height: 220 }}>
        <ResponsiveContainer>
          <LineChart data={data} margin={{ top: 8, right: 16, bottom: 0, left: 0 }}>
            <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" />
            <XAxis dataKey="S" tick={{ fontSize: 11, fill: "var(--muted)" }} interval={Math.round(data.length / 8)} />
            <YAxis tick={{ fontSize: 11, fill: "var(--muted)" }} width={56} />
            <Tooltip formatter={(v) => fmtSigned(v)} labelFormatter={(l) => `SPX ${l}`} />
            <ReferenceLine y={0} stroke="var(--muted)" />
            <ReferenceLine x={S0} stroke="var(--muted)" strokeDasharray="4 4" />
            <Line type="linear" dataKey="pnl" stroke="#E8A33D" dot={false} strokeWidth={2} />
          </LineChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}

function bookStats(trades, exits, books) {
  const ids = new Set(trades.map((t) => t.id));
  return Object.fromEntries(books.map(([b]) => {
    const ex = exits.filter((x) => x.book === b && ids.has(x.trade_id) && x.pnl != null);
    const total = ex.reduce((a, x) => a + num(x.pnl), 0);
    const wins = ex.filter((x) => num(x.pnl) > 0).length;
    return [b, { n: ex.length, total, avg: ex.length ? total / ex.length : null, win: ex.length ? (wins / ex.length) * 100 : null }];
  }));
}

function StatsTable({ rows, books }) {
  const th = { textAlign: "right" };
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Tanda</th>
            <th>Libro</th>
            <th style={th}>Cerradas</th>
            <th style={th}>Resultado</th>
            <th style={th}>Media</th>
            <th style={th}>% ganadoras</th>
          </tr>
        </thead>
        <tbody>
          {rows.flatMap(({ key, label, stats }) => books.map(([b, bl], i) => {
            const x = stats[b];
            return (
              <tr key={key + b}>
                <td>{i === 0 ? label : ""}</td>
                <td>{bl}</td>
                <td style={th}>{x.n}</td>
                <td style={{ ...th, color: signColor(x.total) }}>{x.n ? fmtSigned(x.total) : "—"}</td>
                <td style={{ ...th, color: signColor(x.avg) }}>{fmtSigned(x.avg)}</td>
                <td style={th}>{x.win == null ? "—" : `${fmtNum(x.win, 0)} %`}</td>
              </tr>
            );
          }))}
        </tbody>
      </table>
    </div>
  );
}

export default function IronCondorExperiment({ session }) {
  const [sortWeekly, setSortWeekly] = useState(null);
  const sortWeeklyG = { spx_entry: (r) => num(r.spx_entry), credit: (r) => num(r.credit), max_loss: (r) => num(r.max_loss), strikes: (r) => strikesText(r), put_wall: (r) => num(r.put_wall) };
  const [sortDaily, setSortDaily] = useState(null);
  const sortDailyG = { spx_entry: (r) => num(r.spx_entry), credit: (r) => num(r.credit), max_loss: (r) => num(r.max_loss), strikes: (r) => strikesText(r), put_wall: (r) => num(r.put_wall) };
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [config, setConfig] = useState(null);
  const [trades, setTrades] = useState([]);
  const [marks, setMarks] = useState([]);
  const [exits, setExits] = useState([]);
  const [dcExits, setDcExits] = useState([]);
  const [subtab, setSubtab] = useState(() => {
    try { return localStorage.getItem("icexp_subtab") || "resumen"; } catch { return "resumen"; }
  });
  useEffect(() => { try { localStorage.setItem("icexp_subtab", subtab); } catch { /* sin almacenamiento */ } }, [subtab]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const uid = session.user.id;
      const [c, t, m, e] = await Promise.all([
        supabase.from("icexp_config").select("user_id,start_date").eq("user_id", uid).maybeSingle(),
        supabase.from("icexp_trades").select("*").eq("user_id", uid).order("entry_ts", { ascending: false }),
        supabase.from("icexp_marks").select("trade_id,ts,spx,value_mid,value_exit,pnl,put_wall,call_wall,mvs,flow,strike_touched,wall_touched,wall_moved,flow_signal").eq("user_id", uid).order("ts", { ascending: true }),
        supabase.from("icexp_exits").select("*").eq("user_id", uid).order("exit_ts", { ascending: true }),
      ]);
      if (cancelled) return;
      const err = [c, t, m, e].find((r) => r.error);
      if (err) setError(err.error.message);
      setConfig(c.data);
      const tr = t.data || [];
      setTrades(tr);
      setMarks(m.data || []);
      setExits(e.data || []);
      const dcIds = [...new Set(tr.map((x) => x.dc_trade_id).filter(Boolean))];
      if (dcIds.length) {
        const d = await supabase.from("dcexp_exits").select("trade_id,book,pnl").eq("user_id", uid).in("trade_id", dcIds);
        if (!cancelled && !d.error) setDcExits(d.data || []);
      }
      setLoading(false);
    })();
    return () => { cancelled = true; };
  }, [session.user.id]);

  const calc = useMemo(() => {
    const exitsByTrade = {};
    for (const x of exits) (exitsByTrade[x.trade_id] ||= {})[x.book] = x;
    const marksByTrade = {};
    for (const m of marks) (marksByTrade[m.trade_id] ||= []).push(m);
    const dcByTrade = {};
    for (const x of dcExits) (dcByTrade[x.trade_id] ||= {})[x.book] = x;
    const weekly = trades.filter((t) => t.kind === "semanal");
    const daily = trades.filter((t) => t.kind === "diario");
    const weeklyRows = ["lunes_mediodia", "lunes_cierre", "martes"].map((o) => ({
      key: o, label: ORIGINS[o], stats: bookStats(weekly.filter((t) => t.origin === o), exits, WEEKLY_BOOKS),
    }));
    weeklyRows.push({ key: "todas", label: "Todas las semanales", stats: bookStats(weekly, exits, WEEKLY_BOOKS) });
    const dailyRows = ["manana_sim", "manana_asim", "manana_em", "diario_14", "diario_14_asim"].map((o) => ({
      key: o, label: ORIGINS[o], stats: bookStats(daily.filter((t) => t.origin === o), exits, DAILY_BOOKS),
    }));
    return { exitsByTrade, marksByTrade, dcByTrade, weekly, daily, weeklyRows, dailyRows };
  }, [trades, marks, exits, dcExits]);

  if (loading) return <div className="panel"><div className="empty">Cargando experimento de iron condor…</div></div>;
  if (!config) {
    return (
      <div className="panel">
        {error && <div className="error-banner" style={{ marginBottom: 12 }}>{error}</div>}
        <div className="empty">Todavía no hay ningún experimento de iron condor configurado.</div>
      </div>
    );
  }

  const th = { textAlign: "right" };
  const mono = { fontFamily: "'IBM Plex Mono', monospace", fontSize: 12 };

  const bookCells = (t, books) => {
    const ex = calc.exitsByTrade[t.id] || {};
    return books.map(([b]) => {
      const x = ex[b];
      return (
        <td key={b} style={{ ...th, color: signColor(x ? num(x.pnl) : null) }}>
          {x ? <>{fmtSigned(num(x.pnl))}<div className="card-sub" style={{ fontSize: 11 }}>{REASONS[x.reason] || x.reason}{x.reason !== "vencimiento" && x.reason !== "viernes" ? ` · ${fmtNYTime(x.exit_ts)}` : ""}</div></> : "abierto"}
        </td>
      );
    });
  };
  const currentPnl = (t, books) => {
    const ex = calc.exitsByTrade[t.id] || {};
    const open = books.some(([b]) => !ex[b]);
    const ms = calc.marksByTrade[t.id] || [];
    const lm = ms[ms.length - 1];
    return open && lm ? num(lm.pnl) : null;
  };

  return (
    <>
      {error && <div className="error-banner">{error}</div>}

      <div className="panel">
        <div className="eyebrow">EXPERIMENTO EN VIVO · IRON CONDOR EN SPX</div>
        <div className="h1">¿Gana más el condor que el doble calendario? ¿Y apoyado en los muros?</div>
        <div className="card-sub" style={{ marginTop: 4 }}>
          Cartera teórica desde el {fmtDate(config.start_date)}, con precios reales de IBKR y sin órdenes. Un condor semanal con los
          mismos strikes que el doble calendario y un condor diario 0DTE por fuera de los muros de gamma, cada uno con varias formas de salir.
          Resultados en $ por operación, con comisiones.
        </div>
        <div className="tabs" style={{ flexWrap: "wrap", marginTop: 10 }}>
          {SUBTABS.map(([k, label]) => (
            <button key={k} className={`tab ${subtab === k ? "active" : ""}`} onClick={() => setSubtab(k)}>{label}</button>
          ))}
        </div>
      </div>

      {subtab === "resumen" && (
        <>
          <div className="panel">
            <div className="panel-head"><div className="panel-title">Semanal · resultados por tanda y libro</div></div>
            <StatsTable rows={calc.weeklyRows} books={WEEKLY_BOOKS} />
          </div>
          <div className="panel">
            <div className="panel-head"><div className="panel-title">Diario 0DTE · resultados por libro</div></div>
            <StatsTable rows={calc.dailyRows} books={DAILY_BOOKS} />
            {trades.length === 0 && (
              <div className="card-sub" style={{ marginTop: 10 }}>
                Todavía no hay operaciones. Las primeras, el {fmtDate(config.start_date)}: diario de mañana a las 16:46 de España,
                semanal a las 17:46 y diario de tarde a las 20:11. El horario completo está en la pestaña Reglas.
              </div>
            )}
          </div>
        </>
      )}

      {subtab === "semanal" && (
        <>
          <Payoff ps={7400} cs={7600} wing={15} T={4 / 365} range={200}
            label="Ejemplo con el SPX en 7.500, vendidas a 100 puntos (≈ delta 0,20 a 4 días), alas de 15, al vencimiento." />
          <div className="panel">
            <div className="panel-head"><div className="panel-title">Operaciones semanales</div></div>
            {calc.weekly.length === 0 ? (
              <div className="empty">Todavía no hay operaciones semanales.</div>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <SortTh label="Entrada" k="entry_ts" sort={sortWeekly} setSort={setSortWeekly} />
                      <SortTh label="Tanda" k="origin" sort={sortWeekly} setSort={setSortWeekly} text />
                      <SortTh label="Strikes" k="strikes" sort={sortWeekly} setSort={setSortWeekly} text />
                      <SortTh label="SPX" k="spx_entry" sort={sortWeekly} setSort={setSortWeekly} style={th} />
                      <SortTh label="Crédito" k="credit" sort={sortWeekly} setSort={setSortWeekly} style={th} />
                      <SortTh label="Pérdida máx." k="max_loss" sort={sortWeekly} setSort={setSortWeekly} style={th} />
                      <th style={th}>P&L actual</th>
                      {WEEKLY_BOOKS.map(([b, bl]) => <th key={b} style={th}>{bl}</th>)}
                      <th style={th}>Doble calendario (toque / viernes)</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sortRows(calc.weekly, sortWeekly, sortWeeklyG).map((t) => {
                      const cur = currentPnl(t, WEEKLY_BOOKS);
                      const dc = t.dc_trade_id ? calc.dcByTrade[t.dc_trade_id] || {} : null;
                      return (
                        <tr key={t.id}>
                          <td>{fmtNY(t.entry_ts)}</td>
                          <td>{ORIGINS[t.origin] || t.origin}</td>
                          <td style={mono}>{strikesText(t)}</td>
                          <td style={th}>{fmtNum(num(t.spx_entry), 0)}</td>
                          <td style={th}>{t.credit == null ? "—" : fmtMoney(num(t.credit) * 100)}</td>
                          <td style={th}>{fmtMoney(num(t.max_loss))}</td>
                          <td style={{ ...th, color: signColor(cur) }}>{fmtSigned(cur)}</td>
                          {bookCells(t, WEEKLY_BOOKS)}
                          <td style={th}>
                            {dc == null ? "—" : (
                              <>
                                <span style={{ color: signColor(dc.toque_strike ? num(dc.toque_strike.pnl) : null) }}>{dc.toque_strike ? fmtSigned(num(dc.toque_strike.pnl)) : "abierto"}</span>
                                {" / "}
                                <span style={{ color: signColor(dc.viernes ? num(dc.viernes.pnl) : null) }}>{dc.viernes ? fmtSigned(num(dc.viernes.pnl)) : "abierto"}</span>
                              </>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}

      {subtab === "diario" && (
        <>
          <Payoff ps={7435} cs={7565} wing={20} T={2 / (24 * 365)} range={120}
            label="Ejemplo con el SPX en 7.500, Put Wall 7.460 y Call Wall 7.540 (vendidas a 25 puntos por fuera), alas de 20, a 2 horas del cierre." />
          <div className="panel">
            <div className="panel-head"><div className="panel-title">Operaciones diarias</div></div>
            {calc.daily.length === 0 ? (
              <div className="empty">Todavía no hay operaciones diarias.</div>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <SortTh label="Día" k="trade_date" sort={sortDaily} setSort={setSortDaily} />
                      <SortTh label="Variante" k="origin" sort={sortDaily} setSort={setSortDaily} text />
                      <SortTh label="Strikes" k="strikes" sort={sortDaily} setSort={setSortDaily} text />
                      <SortTh label="SPX" k="spx_entry" sort={sortDaily} setSort={setSortDaily} style={th} />
                      <SortTh label="Muros (entrada)" k="put_wall" sort={sortDaily} setSort={setSortDaily} style={th} />
                      <SortTh label="Crédito" k="credit" sort={sortDaily} setSort={setSortDaily} style={th} />
                      <SortTh label="Pérdida máx." k="max_loss" sort={sortDaily} setSort={setSortDaily} style={th} />
                      <th>Revisiones (muros · flujo % arriba)</th>
                      {DAILY_BOOKS.map(([b, bl]) => <th key={b} style={th}>{bl}</th>)}
                    </tr>
                  </thead>
                  <tbody>
                    {sortRows(calc.daily, sortDaily, sortDailyG).map((t) => {
                      const ms = (calc.marksByTrade[t.id] || []).slice(1);
                      return (
                        <tr key={t.id}>
                          <td>{fmtDate(t.trade_date)}</td>
                          <td>{ORIGINS[t.origin] || t.origin}{t.regime ? ` · gamma ${t.regime}` : ""}</td>
                          <td style={mono}>{strikesText(t)}</td>
                          <td style={th}>{fmtNum(num(t.spx_entry), 0)}</td>
                          <td style={th}>{fmtNum(num(t.put_wall), 0)} / {fmtNum(num(t.call_wall), 0)}</td>
                          <td style={th}>{t.credit == null ? "—" : fmtMoney(num(t.credit) * 100)}</td>
                          <td style={th}>{fmtMoney(num(t.max_loss))}</td>
                          <td style={{ fontSize: 12 }}>
                            {ms.length === 0 ? "—" : ms.map((m, i) => {
                              const pct = m.flow && m.flow.pct_arriba != null ? Math.round(Number(m.flow.pct_arriba)) : null;
                              return (
                                <div key={i}>
                                  {fmtNYTime(m.ts)}: {fmtNum(num(m.put_wall), 0)}/{fmtNum(num(m.call_wall), 0)}
                                  {m.wall_moved ? " ⚠" : ""} · {pct == null ? "—" : `${pct} %`}{m.flow_signal ? " ⚠" : ""}
                                  <span style={{ color: signColor(num(m.pnl)) }}> · {fmtSigned(num(m.pnl))}</span>
                                </div>
                              );
                            })}
                          </td>
                          {bookCells(t, DAILY_BOOKS)}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
            <div className="card-sub" style={{ marginTop: 8 }}>⚠ en muros: un muro se ha acercado al precio respecto a la entrada. ⚠ en flujo: en la última media hora se negoció ≥ 70 % del volumen por encima o ≤ 30 % (por debajo).</div>
          </div>
        </>
      )}

      {subtab === "reglas" && (
        <div className="panel">
          <div className="panel-head"><div className="panel-title">Horario (hora de España)</div></div>
          <div className="table-wrap" style={{ marginBottom: 16 }}>
            <table>
              <thead><tr><th>Qué</th><th style={{ textAlign: "right" }}>España</th><th style={{ textAlign: "right" }}>Nueva York</th></tr></thead>
              <tbody>
                {SCHEDULE.map(([k, es, ny], i) => (
                  <tr key={i}><td>{k}</td><td style={{ textAlign: "right", fontWeight: 600 }}>{es}</td><td style={{ textAlign: "right", color: "var(--muted)" }}>{ny}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="panel-head"><div className="panel-title">Reglas</div></div>
          <div className="table-wrap">
            <table>
              <tbody>
                {RULES.map(([k, v]) => (
                  <tr key={k}><td style={{ whiteSpace: "nowrap", verticalAlign: "top", fontWeight: 600 }}>{k}</td><td>{v}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </>
  );
}
