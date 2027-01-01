import { Fragment, useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { supabase } from "./supabaseClient";
import { SortTh, sortRows } from "./tableSort";

// Radar de temas y cesta de la compra. El contenido (temas, motivos y qué vigilar) lo escribe Claude
// en radar_themes y radar_basket (resumen de los lunes y revisiones). Esta vista solo lee, actualiza
// los precios de la cesta y permite a Rafa fijar el precio de aviso de cada empresa.

const FINNHUB_KEY = import.meta.env.VITE_FINNHUB_API_KEY;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const num = (v) => (v == null ? null : Number(v));
const money = (n) => (n == null ? "—" : `${n.toLocaleString("es-ES", { useGrouping: "always", minimumFractionDigits: 2, maximumFractionDigits: 2 })} $`);
const pctTxt = (n) => (n == null ? "—" : `${n > 0 ? "+" : ""}${n.toLocaleString("es-ES", { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%`);
const dmy = (iso) => (iso ? String(iso).slice(0, 10).split("-").reverse().join("/") : "—");
const color = (n) => (!n ? "var(--muted)" : n > 0 ? "var(--gain)" : "var(--loss)");
const STATUS = { abierto: "Abierto", propuesto: "Propuesto", cerrado: "Cerrado", descartado: "Descartado" };

async function quote(ticker) {
  const res = await fetch(`https://finnhub.io/api/v1/quote?symbol=${encodeURIComponent(ticker)}&token=${FINNHUB_KEY}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const d = await res.json();
  if (!d.c) throw new Error("sin cotización");
  return { price: d.c, at: d.t ? new Date(d.t * 1000).toISOString() : new Date().toISOString() };
}

function AlertInput({ row, onSaved }) {
  const shown = row.alert_price == null ? "" : String(row.alert_price).replace(".", ",");
  const [val, setVal] = useState(shown);
  const [msg, setMsg] = useState(null);
  async function save() {
    if (val.trim() === shown) return;
    const clean = val.trim().replace(/\s|\$/g, "");
    const n = clean === "" ? null : Number(clean.includes(",") ? clean.replace(/\./g, "").replace(",", ".") : clean);
    if (n != null && !(n > 0)) { setMsg("Precio no válido"); return; }
    const { error } = await supabase.from("radar_basket").update({ alert_price: n }).eq("id", row.id);
    setMsg(error ? "No se ha guardado" : null);
    if (!error) onSaved(row.id, { alert_price: n });
  }
  return (
    <div onClick={(e) => e.stopPropagation()}>
      <input className="price-input" inputMode="decimal" aria-label={`Precio de aviso de ${row.name}`} placeholder="Sin fijar" value={val}
        onChange={(e) => setVal(e.target.value)} onBlur={save} onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()} style={{ width: 92, textAlign: "right" }} />
      {msg && <div style={{ color: "var(--loss)", fontSize: 12 }}>{msg}</div>}
    </div>
  );
}

const Field = ({ label, children }) => children ? (
  <div style={{ marginTop: 10 }}><div style={{ fontSize: 12, color: "var(--muted)", marginBottom: 2 }}>{label}</div><div>{children}</div></div>
) : null;

export default function Radar() {
  const [basket, setBasket] = useState(null);
  const [themes, setThemes] = useState([]);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(null);
  const [sort, setSort] = useState({ key: "ticker", dir: "asc" });

  const patch = (id, p) => setBasket((cur) => cur.map((r) => (r.id === id ? { ...r, ...p } : r)));

  async function refresh(rows) {
    if (!FINNHUB_KEY) { setNotice("No se pueden actualizar los precios aquí; se muestran los últimos guardados."); return; }
    setBusy(true); setNotice(null);
    const failed = [];
    for (const r of rows) {
      try {
        const q = await quote(r.ticker);
        patch(r.id, { last_price: q.price, last_price_at: q.at });
        await supabase.from("radar_basket").update({ last_price: q.price, last_price_at: q.at }).eq("id", r.id);
      } catch { failed.push(r.ticker); }
      await sleep(150);
    }
    if (failed.length) setNotice(`Sin precio nuevo para ${failed.join(", ")}; se muestra el último guardado.`);
    setBusy(false);
  }

  useEffect(() => {
    let alive = true;
    (async () => {
      const [b, t] = await Promise.all([
        supabase.from("radar_basket").select("*").order("ticker"),
        supabase.from("radar_themes").select("*").order("num"),
      ]);
      if (!alive) return;
      if (b.error || t.error) { setError((b.error || t.error).message); return; }
      setBasket(b.data); setThemes(t.data);
      refresh(b.data.filter((r) => r.status === "vigilando"));
    })();
    return () => { alive = false; };
  }, []);

  if (error) return <div className="panel"><div className="empty">No se ha podido cargar el radar: {error}</div></div>;
  if (!basket) return <div className="panel"><div className="empty">Cargando…</div></div>;

  const rows = sortRows(basket.filter((r) => r.status === "vigilando").map((r) => {
    const last = num(r.last_price), ref = num(r.ref_price), alert = num(r.alert_price);
    return { ...r, last, ref, alert, change: last && ref ? (last / ref - 1) * 100 : null, hit: last != null && alert != null && last <= alert };
  }), sort);
  const past = basket.filter((r) => r.status !== "vigilando");
  const active = themes.filter((t) => t.status === "abierto" || t.status === "propuesto");
  const closed = themes.filter((t) => t.status === "cerrado" || t.status === "descartado");
  const hits = rows.filter((r) => r.hit);

  return (
    <>
      <div className="panel" style={{ marginBottom: 16 }}>
        <div className="panel-head" style={{ flexWrap: "wrap", gap: 8 }}>
          <div className="panel-title">Cesta de la compra</div>
          <button className="btn btn-ghost" style={{ padding: "6px 12px", fontSize: 13 }} disabled={busy} onClick={() => refresh(rows)}>
            <RefreshCw size={14} /> {busy ? "Actualizando…" : "Actualizar precios"}
          </button>
        </div>
        <p style={{ color: "var(--muted)", fontSize: 13, margin: "0 0 12px" }}>
          Empresas que gustan, a la espera de mejor precio o de ver sus resultados. Pulsa una para leer el motivo. Puedes escribir tú el precio de aviso.
        </p>
        {hits.length > 0 && <p style={{ color: "var(--gain)", fontWeight: 600 }}>Han llegado a su precio de aviso: {hits.map((r) => r.name).join(", ")}. Toca revisarlas.</p>}
        {notice && <p style={{ color: "var(--muted)", fontSize: 13 }}>{notice}</p>}
        <div style={{ overflowX: "auto" }}>
          <table>
            <thead><tr>
              <SortTh label="Empresa" k="ticker" sort={sort} setSort={setSort} text />
              <SortTh label="Precio" k="last" sort={sort} setSort={setSort} style={{ textAlign: "right" }} />
              <SortTh label="Desde que entró" k="change" sort={sort} setSort={setSort} style={{ textAlign: "right" }} />
              <SortTh label="Precio de aviso" k="alert" sort={sort} setSort={setSort} style={{ textAlign: "right" }} />
              <th>Motor</th><th>Próxima revisión</th>
            </tr></thead>
            <tbody>
              {rows.map((r) => (
                <Fragment key={r.id}>
                  <tr onClick={() => setOpen(open === r.id ? null : r.id)} style={{ cursor: "pointer" }}>
                    <td>
                      <button aria-expanded={open === r.id} style={{ background: "none", border: 0, padding: 0, color: "inherit", font: "inherit", textAlign: "left", cursor: "pointer" }}>
                        <b>{r.ticker}</b> <span style={{ color: "var(--muted)" }}>{r.name}</span>
                      </button>
                    </td>
                    <td className="mono" style={{ textAlign: "right", whiteSpace: "nowrap" }}>{money(r.last)}<div style={{ fontSize: 11, color: "var(--muted)" }}>{dmy(r.last_price_at)}</div></td>
                    <td className="mono" style={{ textAlign: "right", color: color(r.change), whiteSpace: "nowrap" }}>{pctTxt(r.change)}<div style={{ fontSize: 11, color: "var(--muted)" }}>desde {money(r.ref)}</div></td>
                    <td style={{ textAlign: "right" }}><AlertInput key={`${r.id}-${r.alert_price}`} row={r} onSaved={patch} /></td>
                    <td>{r.motor || "Sin datos"}</td>
                    <td>{r.next_check || r.alert_note || "—"}</td>
                  </tr>
                  {open === r.id && (
                    <tr><td colSpan={6} style={{ whiteSpace: "normal", lineHeight: 1.5, paddingBottom: 16 }}>
                      <div style={{ maxWidth: "min(760px, calc(100vw - 96px))", position: "sticky", left: 0 }}>
                        <Field label="Por qué gusta">{r.likes}</Field>
                        <Field label="Qué tiene que demostrar">{r.watch}</Field>
                        <Field label="Precio de aviso">{r.alert_note}</Field>
                        <Field label="En la cesta desde">{dmy(r.added_date)}</Field>
                      </div>
                    </td></tr>
                  )}
                </Fragment>
              ))}
              {rows.length === 0 && <tr><td colSpan={6} className="empty">La cesta está vacía.</td></tr>}
            </tbody>
          </table>
        </div>
        {past.length > 0 && <p style={{ color: "var(--muted)", fontSize: 13 }}>Fuera de la cesta: {past.map((r) => `${r.name} (${r.status}${r.status_note ? `: ${r.status_note}` : ""})`).join(" · ")}</p>}
      </div>

      <div className="panel" style={{ marginBottom: 16 }}>
        <div className="panel-head"><div className="panel-title">Temas que estamos siguiendo</div></div>
        <p style={{ color: "var(--muted)", fontSize: 13, margin: "0 0 4px" }}>Se abre un tema cuando coinciden tres o más señales independientes en unas cuatro semanas. Se revisan los lunes.</p>
        {active.map((t) => (
          <section key={t.id} style={{ borderTop: "1px solid var(--border)", padding: "16px 0", lineHeight: 1.5, fontSize: 14 }}>
            <h3 style={{ margin: 0, fontSize: 16 }}>{t.title}</h3>
            <div style={{ color: "var(--muted)", fontSize: 13, marginTop: 2 }}>
              {t.status === "propuesto" ? `Propuesto el ${dmy(t.opened_date)}, pendiente de tu visto bueno` : `Abierto desde el ${dmy(t.opened_date)}`}. Revisado el {dmy(t.reviewed_date)}{t.trend ? `: ${t.trend.charAt(0).toLowerCase()}${t.trend.slice(1)}` : ""}.
            </div>
            <p style={{ margin: "10px 0 0", maxWidth: 760 }}>{t.summary}</p>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 300px), 1fr))", columnGap: 28 }}>
              <Field label="A favor">{t.pros}</Field>
              <Field label="En contra">{t.cons}</Field>
              <Field label="Empresas afectadas">{t.companies}</Field>
              <Field label="Qué vigilar">{t.watch}</Field>
            </div>
          </section>
        ))}
        {active.length === 0 && <div className="empty">No hay temas abiertos.</div>}
        {closed.length > 0 && <p style={{ borderTop: "1px solid var(--border)", paddingTop: 12, color: "var(--muted)", fontSize: 13 }}>
          {closed.map((t) => `${t.title} (${STATUS[t.status].toLowerCase()}): ${t.summary}`).join(" · ")}</p>}
      </div>
    </>
  );
}
