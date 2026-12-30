import React, { useEffect, useMemo, useState } from "react";
import { LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, ReferenceLine } from "recharts";
import { supabase } from "./supabaseClient";
import { parseIbkrStatement } from "./ibkrImport";
import { buildDayTrades } from "./daytrades";
import { sortRows, SortTh } from "./tableSort";

const n0 = (v, d = 0) => Number(v).toLocaleString("es-ES", { useGrouping: "always", minimumFractionDigits: d, maximumFractionDigits: d });
const usd = (v) => (v == null ? "—" : `${v > 0 ? "+" : ""}${n0(v, 2)} $`);
const pc = (v, d = 0) => (v == null ? "—" : `${n0(v, d)}%`);
const color = (v) => (v == null ? "var(--muted)" : v >= 0 ? "var(--gain)" : "var(--loss)");
const dmy = (d) => d.split("-").reverse().join("/");
const spain = (iso) => new Date(iso).toLocaleTimeString("es-ES", { timeZone: "Europe/Madrid", hour: "2-digit", minute: "2-digit" });
const MONTHS = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];
const WEEK = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];
const minutes = (t) => Math.round((new Date(t.close_at) - new Date(t.open_at)) / 60000);
const duration = (m) => (m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`);
const sum = (l, f) => l.reduce((a, t) => a + f(t), 0);

export async function saveDayTrades(userId, list) {
  const rows = [...new Map(list.map((t) => [t.key, { ...t, user_id: userId }])).values()];
  for (let i = 0; i < rows.length; i += 200) {
    const { error } = await supabase.from("daytrades").upsert(rows.slice(i, i + 200), { onConflict: "user_id,key" });
    if (error) throw error;
  }
  return rows.length;
}

function stats(list) {
  const wins = list.filter((t) => t.pnl > 0), losses = list.filter((t) => t.pnl <= 0);
  const gain = sum(wins, (t) => t.pnl), loss = -sum(losses, (t) => t.pnl);
  const avgWin = wins.length ? gain / wins.length : null, avgLoss = losses.length ? loss / losses.length : null;
  const risked = list.filter((t) => t.risk > 0);
  return {
    n: list.length, wins: wins.length, losses: losses.length, pnl: gain - loss, commissions: sum(list, (t) => t.commissions),
    winRate: list.length ? (wins.length / list.length) * 100 : null, avgWin, avgLoss,
    avg: list.length ? (gain - loss) / list.length : null,
    factor: loss > 0 ? gain / loss : null,
    breakeven: avgWin != null && avgLoss != null ? (avgLoss / (avgWin + avgLoss)) * 100 : null,
    onRisk: risked.length ? (sum(risked, (t) => t.pnl) / sum(risked, (t) => t.risk)) * 100 : null,
  };
}

const DIMENSIONS = [
  { id: "year", label: "Año", key: (t) => t.date.slice(0, 4), order: (t) => -t.date.slice(0, 4) },
  { id: "month", label: "Mes", key: (t) => `${MONTHS[t.date.slice(5, 7) - 1]} ${t.date.slice(0, 4)}`, order: (t) => -t.date.slice(0, 7).replace("-", "") },
  { id: "strategy", label: "Estrategia", key: (t) => t.strategy },
  { id: "tag", label: "Mi sistema", key: (t) => t.tag || "Sin etiquetar" },
  { id: "hour", label: "Hora de entrada (España)", key: (t) => `${spain(t.open_at).slice(0, 2)}:00 – ${spain(t.open_at).slice(0, 2)}:59`, order: (t) => Number(spain(t.open_at).slice(0, 2)) },
  { id: "duration", label: "Duración", key: (t) => { const m = minutes(t); return m < 5 ? "menos de 5 min" : m < 15 ? "5 a 15 min" : m < 60 ? "15 a 60 min" : m < 180 ? "1 a 3 h" : "más de 3 h"; }, order: (t) => minutes(t) },
  { id: "nth", label: "Nº de operación del día", key: (t) => (t.nth >= 4 ? "4ª o más" : `${t.nth}ª`), order: (t) => Math.min(t.nth, 4) },
  { id: "weekday", label: "Día de la semana", key: (t) => WEEK[new Date(t.date).getUTCDay()], order: (t) => new Date(t.date).getUTCDay() },
  { id: "underlying", label: "Subyacente", key: (t) => t.underlying },
  { id: "dte", label: "Vencimiento", key: (t) => (t.dte == null ? "Acciones" : t.dte === 0 ? "Mismo día (0DTE)" : t.dte <= 7 ? "1 a 7 días" : "más de 7 días"), order: (t) => t.dte ?? -1 },
  { id: "exit", label: "Cómo se cerró", key: (t) => ({ cierre: "Cerrada por ti", vencimiento: "Dejada vencer", "liquidación": "Liquidada en contra" }[t.exit_type] || t.exit_type) },
];

export default function DayTrading({ session }) {
  const [trades, setTrades] = useState(null);
  const [msg, setMsg] = useState("");
  const [period, setPeriod] = useState("all");
  const [under, setUnder] = useState("");
  const [strategy, setStrategy] = useState("");
  const [tag, setTag] = useState("");
  const [dim, setDim] = useState("strategy");
  const [sort, setSort] = useState(null);
  const [sortOps, setSortOps] = useState(null);
  const [shown, setShown] = useState(30);

  async function load() {
    const all = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await supabase.from("daytrades").select("*").order("open_at").range(from, from + 999);
      if (error) { setMsg(error.message); break; }
      all.push(...(data || []));
      if (!data || data.length < 1000) break;
    }
    const perDay = {};
    setTrades(all.map((t) => ({
      ...t, pnl: Number(t.pnl), commissions: Number(t.commissions), risk: t.risk == null ? null : Number(t.risk), contracts: Number(t.contracts),
      nth: (perDay[t.date] = (perDay[t.date] || 0) + 1),
    })));
  }
  useEffect(() => { load(); }, []);

  async function upload(e) {
    const files = [...e.target.files];
    e.target.value = "";
    if (!files.length) return;
    setMsg("Leyendo informes…");
    try {
      const list = [];
      for (const f of files) list.push(...buildDayTrades(parseIbkrStatement(await f.text())));
      const n = await saveDayTrades(session.user.id, list);
      await load();
      setMsg(n ? `${n} operaciones intradía leídas de ${files.length} informe(s). Las repetidas no se duplican.` : "En esos archivos no hay operaciones abiertas y cerradas el mismo día.");
    } catch (err) {
      setMsg(`No se han podido guardar: ${err.message}`);
    }
  }

  async function saveField(id, field, value) {
    const v = value.trim() || null;
    if ((trades.find((t) => t.id === id)?.[field] || null) === v) return;
    setTrades((prev) => prev.map((t) => (t.id === id ? { ...t, [field]: v } : t)));
    const { error } = await supabase.from("daytrades").update({ [field]: v }).eq("id", id);
    if (error) setMsg(error.message);
  }

  // las asignaciones no tienen el resultado completo en la opción: fuera; solo dólares para no mezclar divisas
  const usable = useMemo(() => (trades || []).filter((t) => t.exit_type !== "asignación" && t.currency === "USD"), [trades]);
  const years = [...new Set(usable.map((t) => t.date.slice(0, 4)))].sort().reverse();
  const since = (days) => new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
  const list = usable.filter((t) =>
    (period === "all" || (period === "30d" ? t.date >= since(30) : period === "90d" ? t.date >= since(90) : t.date.startsWith(period))) &&
    (!under || t.underlying === under) && (!strategy || t.strategy === strategy) && (!tag || (t.tag || "Sin etiquetar") === tag));
  const s = stats(list);

  const d = DIMENSIONS.find((x) => x.id === dim);
  const groups = {};
  list.forEach((t) => { const k = d.key(t); (groups[k] || (groups[k] = { key: k, order: d.order ? d.order(t) : null, items: [] })).items.push(t); });
  let rows = Object.values(groups).map((g) => ({ key: g.key, order: g.order, ...stats(g.items) }));
  rows.sort((a, b) => (d.order ? a.order - b.order : b.n - a.n));
  rows = sortRows(rows, sort, { key: (r) => r.order ?? r.key, n: (r) => r.n, winRate: (r) => r.winRate, breakeven: (r) => r.breakeven, pnl: (r) => r.pnl, avgWin: (r) => r.avgWin, avgLoss: (r) => r.avgLoss, onRisk: (r) => r.onRisk });

  let acc = 0;
  const chart = list.map((t) => ({ t: new Date(t.open_at).getTime(), date: t.date, total: Math.round((acc += t.pnl)) }));
  // con un año elegido, el eje va de enero a diciembre aunque haya meses sin operaciones
  const isYear = /^\d{4}$/.test(period);
  const domain = isYear ? [Date.UTC(period, 0, 1), Date.UTC(period, 11, 31)] : ["dataMin", "dataMax"];
  const ticks = isYear ? MONTHS.map((_, m) => Date.UTC(period, m, 1)) : undefined;
  const tickLabel = (t) => { const x = new Date(t); return isYear ? MONTHS[x.getUTCMonth()] : `${MONTHS[x.getUTCMonth()]} ${String(x.getUTCFullYear()).slice(2)}`; };
  const ops = sortRows([...list].reverse(), sortOps, { date: (t) => t.open_at, underlying: (t) => t.underlying, strategy: (t) => t.strategy, dur: minutes, pnl: (t) => t.pnl, pct: (t) => (t.risk > 0 ? t.pnl / t.risk : null), tag: (t) => t.tag || "" });

  const options = (f) => [...new Set(usable.map(f))].sort();
  const select = (value, set, all, values) => (
    <select value={value} onChange={(e) => set(e.target.value)} style={{ width: "auto" }}>
      <option value="">{all}</option>
      {values.map((v) => <option key={v} value={v}>{v}</option>)}
    </select>
  );
  const card = (label, value, sub, col) => (
    <div className="card">
      <div className="card-label">{label}</div>
      <div className="card-value" style={col ? { color: col } : undefined}>{value}</div>
      <div className="card-sub">{sub}</div>
    </div>
  );
  const th = (label, k, st, set) => <SortTh label={label} k={k} sort={st} setSort={set} />;

  const uploader = (
    <label className="btn btn-gold" style={{ padding: "6px 12px", fontSize: 13, cursor: "pointer" }}>
      Cargar informes de IBKR
      <input type="file" accept=".csv" multiple onChange={upload} style={{ display: "none" }} />
    </label>
  );

  if (!trades) return <div className="panel"><div className="empty">{msg || "Cargando…"}</div></div>;

  return (
    <>
      <div className="panel">
        <div className="panel-head" style={{ flexWrap: "wrap", gap: 10, marginBottom: 6 }}>
          <div className="panel-title">Day trading</div>
          {uploader}
        </div>
        <div className="card-sub">Operaciones abiertas y cerradas el mismo día. Puedes elegir varios informes CSV a la vez; aquí solo se leen las intradía, no cambia tus trades.</div>
        {msg && <div style={{ fontSize: 13, color: "var(--gold)", marginTop: 8 }}>{msg}</div>}
      </div>

      {usable.length === 0 ? (
        <div className="panel"><div className="empty">Aún no hay operaciones. Carga tus informes de IBKR de 2023 a hoy.</div></div>
      ) : (
        <>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
            <div className="tabs" style={{ flexWrap: "wrap" }}>
              {[["all", "Todo"], ...years.map((y) => [y, y]), ["90d", "90 días"], ["30d", "30 días"]].map(([id, label]) => (
                <button key={id} className={`tab ${period === id ? "active" : ""}`} onClick={() => setPeriod(id)}>{label}</button>
              ))}
            </div>
            {select(under, setUnder, "Todos los subyacentes", options((t) => t.underlying))}
            {select(strategy, setStrategy, "Todas las estrategias", options((t) => t.strategy))}
            {select(tag, setTag, "Todos mis sistemas", options((t) => t.tag || "Sin etiquetar"))}
          </div>

          <div className="cards">
            {card("Resultado neto", usd(s.pnl), `comisiones ya descontadas: ${n0(s.commissions)} $`, color(s.pnl))}
            {card("Aciertos", pc(s.winRate), `${s.wins} ganadas · ${s.losses} perdidas · ${s.n} en total`)}
            {card("Para no perder necesitas", pc(s.breakeven), "de aciertos, con tu ganancia y pérdida medias", s.breakeven == null ? null : color(s.winRate - s.breakeven))}
            {card("Factor de beneficio", s.factor == null ? "—" : n0(s.factor, 2), "lo ganado entre lo perdido (más de 1 = ganas)", s.factor == null ? null : color(s.factor - 1))}
            {card("Ganancia media", usd(s.avgWin), "por operación ganada", "var(--gain)")}
            {card("Pérdida media", s.avgLoss == null ? "—" : usd(-s.avgLoss), "por operación perdida", "var(--loss)")}
            {card("Media por operación", usd(s.avg), "lo que deja cada vez que entras", color(s.avg))}
            {card("Sobre lo arriesgado", pc(s.onRisk, 1), "resultado entre riesgo máximo", color(s.onRisk))}
          </div>

          <div className="panel">
            <div className="panel-head"><div className="panel-title">Resultado acumulado en el tiempo</div></div>
            <ResponsiveContainer width="100%" height={240}>
              <LineChart data={chart} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
                <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" vertical={false} />
                <XAxis dataKey="t" type="number" domain={domain} ticks={ticks} tickFormatter={tickLabel} tick={{ fill: "#7E8CA6", fontSize: 11 }} tickLine={false} minTickGap={isYear ? 5 : 30} />
                <YAxis tick={{ fill: "#7E8CA6", fontSize: 11 }} tickLine={false} width={60} tickFormatter={(v) => n0(v)} />
                <ReferenceLine y={0} stroke="#20304C" />
                <Tooltip contentStyle={{ background: "#0E1626", border: "1px solid #20304C", borderRadius: 8, fontSize: 13 }} formatter={(v) => [usd(v), "Acumulado"]} labelFormatter={(t) => new Date(t).toLocaleDateString("es-ES", { timeZone: "Europe/Madrid" })} />
                <Line type="stepAfter" dataKey="total" stroke="#E8A33D" strokeWidth={2} dot={false} />
              </LineChart>
            </ResponsiveContainer>
          </div>

          <div className="panel">
            <div className="panel-head"><div className="panel-title">Buscar patrones</div></div>
            <div className="tabs" style={{ flexWrap: "wrap", marginBottom: 12 }}>
              {DIMENSIONS.map((x) => (
                <button key={x.id} className={`tab ${dim === x.id ? "active" : ""}`} onClick={() => { setDim(x.id); setSort(null); }}>{x.label}</button>
              ))}
            </div>
            <div className="table-wrap summary-table">
              <table>
                <thead><tr>{th(d.label, "key", sort, setSort)}{th("Operaciones", "n", sort, setSort)}{th("Aciertos", "winRate", sort, setSort)}{th("Necesario", "breakeven", sort, setSort)}{th("Resultado", "pnl", sort, setSort)}{th("Gana de media", "avgWin", sort, setSort)}{th("Pierde de media", "avgLoss", sort, setSort)}{th("% s/ riesgo", "onRisk", sort, setSort)}</tr></thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.key} style={r.n < 10 ? { opacity: 0.55 } : undefined}>
                      <td style={{ fontWeight: 500 }}>{r.key}</td>
                      <td className="mono">{r.n}</td>
                      <td className="mono">{pc(r.winRate)}</td>
                      <td className="mono" style={{ color: "var(--muted)" }}>{pc(r.breakeven)}</td>
                      <td className="mono" style={{ color: color(r.pnl) }}>{usd(r.pnl)}</td>
                      <td className="mono">{usd(r.avgWin)}</td>
                      <td className="mono">{r.avgLoss == null ? "—" : usd(-r.avgLoss)}</td>
                      <td className="mono" style={{ color: color(r.onRisk) }}>{pc(r.onRisk, 1)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="card-sub" style={{ marginTop: 6 }}>En gris, los grupos con menos de 10 operaciones: son pocas para sacar conclusiones.</div>
          </div>

          <div className="panel">
            <div className="panel-head"><div className="panel-title">Operaciones</div></div>
            <datalist id="dt-tags">{options((t) => t.tag || "").filter(Boolean).map((v) => <option key={v} value={v} />)}</datalist>
            <div className="table-wrap summary-table">
              <table>
                <thead><tr>{th("Fecha y hora", "date", sortOps, setSortOps)}{th("Subyacente", "underlying", sortOps, setSortOps)}{th("Estrategia", "strategy", sortOps, setSortOps)}{th("Duración", "dur", sortOps, setSortOps)}{th("Resultado", "pnl", sortOps, setSortOps)}{th("% s/ riesgo", "pct", sortOps, setSortOps)}{th("Mi sistema", "tag", sortOps, setSortOps)}<th>Nota</th></tr></thead>
                <tbody>
                  {ops.slice(0, shown).map((t) => (
                    <tr key={t.id}>
                      <td className="mono" style={{ fontSize: 12 }}>{dmy(t.date)} {spain(t.open_at)}–{spain(t.close_at)}</td>
                      <td style={{ fontWeight: 500 }}>{t.underlying}</td>
                      <td>{t.strategy}<div className="mono" style={{ fontSize: 11, color: "var(--muted)" }}>{t.legs}</div></td>
                      <td className="mono">{duration(minutes(t))}</td>
                      <td className="mono" style={{ color: color(t.pnl) }}>{usd(t.pnl)}</td>
                      <td className="mono">{t.risk > 0 ? pc((t.pnl / t.risk) * 100, 1) : "—"}</td>
                      <td><input key={`${t.id}-${t.tag}`} list="dt-tags" defaultValue={t.tag || ""} placeholder="—" onBlur={(e) => saveField(t.id, "tag", e.target.value)} style={{ width: 120 }} /></td>
                      <td><input key={`${t.id}-${t.note}`} defaultValue={t.note || ""} placeholder="—" onBlur={(e) => saveField(t.id, "note", e.target.value)} style={{ width: 160 }} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {ops.length > shown && <button className="tab" style={{ marginTop: 10 }} onClick={() => setShown(shown + 100)}>Ver más ({ops.length - shown})</button>}
          </div>
        </>
      )}
    </>
  );
}
