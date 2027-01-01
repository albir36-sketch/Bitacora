import { useEffect, useMemo, useState } from "react";
import { supabase } from "./supabaseClient";
import { Download } from "lucide-react";
import { carryForward, computeFiscal, ETC_TICKERS, otherCapitalIncome } from "./fiscal";
import { downloadFiscalReport } from "./fiscalReport";

// Vista «Fiscal»: plusvalías y minusvalías como las calcula Hacienda (IRPF), en euros.
// El cálculo está en fiscal.js; aquí solo se cargan los tipos de cambio del BCE y se muestra.

const eur = (n) => (n == null || Number.isNaN(n) ? "—" : n.toLocaleString("es-ES", { style: "currency", currency: "EUR", minimumFractionDigits: 2, maximumFractionDigits: 2, useGrouping: "always" }));
// useGrouping "always": es-ES omite el punto de millares en números de 4 cifras (1234 → "1234"); así sale siempre 1.234
const num = (n, d = 2) => (n == null ? "—" : n.toLocaleString("es-ES", { minimumFractionDigits: d, maximumFractionDigits: d, useGrouping: "always" }));
const numFree = (n) => (n == null ? "—" : n.toLocaleString("es-ES", { useGrouping: "always", maximumFractionDigits: 4, useGrouping: "always" }));
const color = (n) => (n == null ? "var(--muted)" : n >= 0 ? "var(--gain)" : "var(--loss)");

const KIND_LABEL = {
  opcion_cerrada: "Opciones cerradas o vencidas",
  opcion_rolada: "Opciones roladas",
  opcion_asignada: "Opciones asignadas o ejercidas",
  venta_acciones: "Ventas de acciones y ETF",
  corto: "Cierres de cortos",
  perdida_liberada: "Pérdidas aplazadas que se liberan",
};

const FX_CACHE_KEY = "bitacora.fx.ecb.v1";

async function fetchEcbRates(fromDate) {
  const to = new Date().toISOString().slice(0, 10);
  const urls = [
    `https://api.frankfurter.dev/v1/${fromDate}..${to}?base=EUR&symbols=USD,GBP,CHF`,
    `https://api.frankfurter.app/${fromDate}..${to}?from=EUR&to=USD,GBP,CHF`,
  ];
  for (const url of urls) {
    try {
      const res = await fetch(url);
      if (!res.ok) continue;
      const json = await res.json();
      const out = {};
      for (const [date, rates] of Object.entries(json.rates || {})) {
        for (const [cur, r] of Object.entries(rates)) (out[cur] ||= {})[date] = r;
      }
      if (Object.keys(out).length) return out;
    } catch { /* probar la siguiente */ }
  }
  return null;
}

async function loadFallbackRates() {
  const out = {};
  let from = 0;
  while (true) {
    const { data, error } = await supabase.from("fx_rates").select("currency,date,rate,source").range(from, from + 999);
    if (error || !data) break;
    for (const r of data) (out[r.currency] ||= {})[r.date] = Number(r.rate);
    if (data.length < 1000) break;
    from += 1000;
  }
  return out;
}

export default function Fiscal({ trades, prices, dividends = [], cashTx = [], onTradesChanged }) {
  const [rates, setRates] = useState(null);
  const [ratesSource, setRatesSource] = useState("");
  const [method, setMethod] = useState("v2172");
  const [fx, setFx] = useState("transmision");
  const [year, setYear] = useState(new Date().getFullYear());
  const [kindFilter, setKindFilter] = useState("all");
  const [mvEdits, setMvEdits] = useState({});
  const [saving, setSaving] = useState("");
  const [report, setReport] = useState({ busy: false, msg: "" });

  const firstDate = useMemo(() => {
    const ds = trades.filter((t) => (t.currency || "USD") !== "EUR").map((t) => t.date).sort();
    return ds[0] || "2020-01-01";
  }, [trades]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const cached = JSON.parse(localStorage.getItem(FX_CACHE_KEY) || "null");
        if (cached && cached.day === new Date().toISOString().slice(0, 10) && cached.from <= firstDate) {
          setRates(cached.rates); setRatesSource("BCE (Frankfurter)"); return;
        }
      } catch { /* sin caché */ }
      const ecb = await fetchEcbRates(firstDate);
      if (cancelled) return;
      if (ecb) {
        setRates(ecb); setRatesSource("BCE (Frankfurter)");
        try { localStorage.setItem(FX_CACHE_KEY, JSON.stringify({ day: new Date().toISOString().slice(0, 10), from: firstDate, rates: ecb })); } catch { /* lleno */ }
        // Guardar en la base de datos para tener los cambios oficiales a mano en otras consultas
        const rows = [];
        for (const [cur, byDate] of Object.entries(ecb)) for (const [date, rate] of Object.entries(byDate)) rows.push({ currency: cur, date, rate, source: "BCE" });
        for (let i = 0; i < rows.length; i += 500) supabase.from("fx_rates").upsert(rows.slice(i, i + 500), { onConflict: "currency,date" }).then(() => {});
      } else {
        const fb = await loadFallbackRates();
        if (cancelled) return;
        setRates(fb); setRatesSource("aproximado (IBKR, semanal) — no se pudo descargar el cambio del BCE");
      }
    })();
    return () => { cancelled = true; };
  }, [firstDate]);

  const result = useMemo(() => {
    if (!rates) return null;
    return computeFiscal(trades, { rates, prices, method, fx, today: new Date().toISOString().slice(0, 10) });
  }, [trades, rates, prices, method, fx]);

  if (!result) return <div className="panel"><div className="empty">Cargando los tipos de cambio del BCE…</div></div>;

  const years = Object.keys(result.years).map(Number).sort((a, b) => b - a);
  const y = result.years[year] || { gains: 0, losses: 0, net: 0, byKind: {} };
  const events = result.events.filter((e) => e.year === year && (kindFilter === "all" || e.kind === kindFilter)).slice().reverse();

  // Compensación entre años: las pérdidas de acciones y opciones solo compensan el 25 % de los
  // dividendos, los intereses y las ventas de ETC; lo que sobra se arrastra hasta 4 años.
  const income = otherCapitalIncome(dividends, cashTx, result.rateFor);
  const carryYears = [...new Set([...years, ...Object.keys(income).map(Number).filter((n) => n >= Math.min(...years))])];
  const carry = carryForward(carryYears.map((yy) => ({ year: yy, gp: result.years[yy]?.net || 0, rcm: (result.years[yy]?.etc || 0) + (income[yy] || 0) })));
  const carryRow = carry.find((c) => c.year === year);

  const missingMv = result.warnings.filter((w) => w.type === "sin_valor_mercado");
  const otherWarnings = result.warnings.filter((w) => w.type !== "sin_valor_mercado");

  async function saveMv(optionId) {
    const v = Number(String(mvEdits[optionId] || "").replace(",", "."));
    if (!v || v <= 0) return;
    setSaving(optionId);
    const { error } = await supabase.from("trades").update({ assign_mv: v }).eq("id", optionId);
    setSaving("");
    if (!error && onTradesChanged) onTradesChanged();
  }

  async function downloadReport() {
    setReport({ busy: true, msg: "" });
    try {
      const { data } = await supabase.from("company_analysis").select("ticker,company_name");
      const names = Object.fromEntries((data || []).filter((c) => c.company_name).map((c) => [c.ticker, c.company_name]));
      await downloadFiscalReport({ trades, dividends, cashTx, rates, ratesSource, names, year, today: new Date().toISOString().slice(0, 10) });
      setReport({ busy: false, msg: "" });
    } catch (e) {
      setReport({ busy: false, msg: `No se ha podido crear el informe: ${e.message}` });
    }
  }

  const sellRows = [...result.sellAllToday].sort((a, b) => (a.ifSoldEur ?? 0) - (b.ifSoldEur ?? 0));

  return (
    <>
      <div className="panel" style={{ marginBottom: 16 }}>
        <div className="panel-head" style={{ flexWrap: "wrap", gap: 8 }}>
          <div className="panel-title">Fiscal (IRPF) · ganancias y pérdidas patrimoniales en euros</div>
          <div className="tabs" style={{ flexWrap: "wrap" }}>
            <button className={`tab ${method === "v2172" ? "active" : ""}`} onClick={() => setMethod("v2172")}>Criterio V2172-21</button>
            <button className={`tab ${method === "ajuste" ? "active" : ""}`} onClick={() => setMethod("ajuste")}>Prima ajusta el coste</button>
          </div>
        </div>
        <div style={{ fontSize: 12, color: "var(--muted)", lineHeight: 1.6 }}>
          {method === "v2172" ? (
            <>Criterio de la consulta vinculante <b>DGT V2172-21</b>: cuando te asignan o ejerces una opción, la opción tiene su propio resultado (prima ± diferencia entre strike y precio de mercado ese día) y las acciones entran o salen a su <b>precio de mercado</b>, no al strike.</>
          ) : (
            <>Criterio alternativo (el que usa IBKR en sus informes): la prima de la opción asignada no tributa aparte, sino que rebaja el coste de las acciones compradas o sube el precio de las vendidas.</>
          )}{" "}
          FIFO por valor, comisiones incluidas y regla de los dos meses para las pérdidas.{" "}
          {fx === "transmision" ? (
            <>Divisas: el resultado se calcula en la moneda original y se pasa a euros con el cambio del día de la venta o el cierre (consulta <b>DGT V1615-25</b>).</>
          ) : (
            <>Divisas: cada importe se pasa a euros con el cambio de su fecha (la compra al de la compra y la venta al de la venta), así que la variación del dólar entra en el resultado.</>
          )}{" "}
          Tipos de cambio: <b>{ratesSource}</b>.
          {" "}Es una ayuda para preparar la declaración: confírmalo con tu gestor.
        </div>
        <div className="tabs" style={{ flexWrap: "wrap", marginTop: 12 }}>
          <button className={`tab ${fx === "transmision" ? "active" : ""}`} onClick={() => setFx("transmision")}>Divisa: cambio del día de la venta</button>
          <button className={`tab ${fx === "fechas" ? "active" : ""}`} onClick={() => setFx("fechas")}>Divisa: cambio de cada fecha</button>
        </div>
        <div className="tabs" style={{ flexWrap: "wrap", marginTop: 12 }}>
          {years.map((yy) => (
            <button key={yy} className={`tab ${year === yy ? "active" : ""}`} onClick={() => setYear(yy)}>{yy}</button>
          ))}
        </div>
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 12, marginTop: 14 }}>
          <button className="btn btn-gold" disabled={report.busy} onClick={downloadReport}>
            <Download size={15} /> {report.busy ? "Preparando…" : `Descargar informe de ${year} para el asesor`}
          </button>
          <span style={{ fontSize: 12, color: "var(--muted)" }}>Excel con todas las operaciones, dividendos y cómo declararlas. Siempre usa el criterio de Hacienda, aunque aquí tengas pulsado el otro.</span>
        </div>
        {report.msg && <div role="alert" style={{ color: "var(--loss)", fontSize: 13, marginTop: 8 }}>{report.msg}</div>}
      </div>

      <div className="cards" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))", marginBottom: 16 }}>
        <div className="card"><div className="card-label">Ganancias {year}</div><div className="card-value" style={{ color: "var(--gain)" }}>{eur(y.gains)}</div></div>
        <div className="card"><div className="card-label">Pérdidas {year}</div><div className="card-value" style={{ color: "var(--loss)" }}>{eur(y.losses)}</div></div>
        <div className="card"><div className="card-label">Saldo neto {year}</div><div className="card-value big" style={{ color: color(y.net) }}>{eur(y.net)}</div>
          <div className="card-sub">Acciones, ETF y opciones</div>
        </div>
        <div className="card"><div className="card-label">Capital mobiliario {year}</div><div className="card-value" style={{ color: color(carryRow?.rcm || 0) }}>{eur(carryRow?.rcm || 0)}</div>
          <div className="card-sub">{y.etc ? `Oro (ETC) ${eur(y.etc)}; resto, dividendos e intereses` : "Dividendos e intereses"}</div>
        </div>
        <div className="card"><div className="card-label">Pérdidas pendientes al cierre de {year}</div><div className="card-value" style={{ color: color(carryRow?.pendingAfter || 0) }}>{eur(carryRow?.pendingAfter || 0)}</div><div className="card-sub">Según la bitácora; compruébalo con tus declaraciones</div></div>
      </div>

      <div className="panel" style={{ marginBottom: 16 }}>
        <div className="panel-head"><div className="panel-title">Desglose de {year}</div></div>
        <div className="table-wrap"><table>
          <thead><tr><th>Concepto</th><th style={{ textAlign: "right" }}>Euros</th></tr></thead>
          <tbody>
            <tr><td><b>Acciones y ETF</b> (ventas, cortos y pérdidas liberadas)</td><td className="mono" style={{ textAlign: "right", fontWeight: 600, color: color((y.byKind.venta_acciones || 0) + (y.byKind.corto || 0) + (y.byKind.perdida_liberada || 0)) }}>{eur((y.byKind.venta_acciones || 0) + (y.byKind.corto || 0) + (y.byKind.perdida_liberada || 0))}</td></tr>
            <tr><td><b>Opciones</b> (cerradas, roladas y asignadas)</td><td className="mono" style={{ textAlign: "right", fontWeight: 600, color: color((y.byKind.opcion_cerrada || 0) + (y.byKind.opcion_rolada || 0) + (y.byKind.opcion_asignada || 0)) }}>{eur((y.byKind.opcion_cerrada || 0) + (y.byKind.opcion_rolada || 0) + (y.byKind.opcion_asignada || 0))}</td></tr>
            {Object.entries(y.byKind).map(([k, v]) => (
              <tr key={k} style={{ cursor: "pointer" }} onClick={() => setKindFilter(kindFilter === k ? "all" : k)}>
                <td>{KIND_LABEL[k] || k}{kindFilter === k ? " ●" : ""}</td>
                <td className="mono" style={{ textAlign: "right", color: color(v) }}>{eur(v)}</td>
              </tr>
            ))}
            {!!y.etc && <tr><td><b>Ventas de ETC</b> (Xetra-Gold y similares): van aparte, como rendimiento del capital mobiliario</td><td className="mono" style={{ textAlign: "right", fontWeight: 600, color: color(y.etc) }}>{eur(y.etc)}</td></tr>}
          </tbody>
        </table></div>
        {!!y.etc && <div style={{ fontSize: 12, color: "var(--muted)", marginTop: 8, lineHeight: 1.5 }}>Un ETC es un título de deuda. Se sigue el criterio de la consulta DGT V0267-25, a falta de que tu asesor lo confirme para el oro físico.</div>}
      </div>

      <div className="panel" style={{ marginBottom: 16 }}>
        <div className="panel-head"><div className="panel-title">Compensación entre años</div></div>
        <div style={{ fontSize: 12, color: "var(--muted)", marginBottom: 10, lineHeight: 1.5 }}>
          Las pérdidas de acciones y opciones compensan enteras otras ganancias de acciones y opciones, pero solo hasta el 25 % de los dividendos, los intereses y las ventas de ETC. Lo que sobra vale para los cuatro años siguientes. Este cálculo supone que cada año se declaró como sale aquí: la cifra buena es la de tus declaraciones (casillas de saldos negativos pendientes).
        </div>
        <div className="table-wrap"><table>
          <thead><tr><th>Año</th><th style={{ textAlign: "right" }}>Acciones y opciones</th><th style={{ textAlign: "right" }}>Capital mobiliario</th><th style={{ textAlign: "right" }}>Pérdidas del año o anteriores aplicadas</th><th style={{ textAlign: "right" }}>Base del ahorro</th><th style={{ textAlign: "right" }}>Pérdidas pendientes al cierre</th></tr></thead>
          <tbody>
            {[...carry].reverse().map((c) => {
              const applied = c.gp < 0 ? c.cross : c.gp + c.rcm - c.base;
              return (
                <tr key={c.year}>
                  <td className="mono">{c.year}</td>
                  <td className="mono" style={{ textAlign: "right", color: color(c.gp) }}>{eur(c.gp)}</td>
                  <td className="mono" style={{ textAlign: "right" }}>{c.rcm ? eur(c.rcm) : "—"}</td>
                  <td className="mono" style={{ textAlign: "right" }}>{applied > 0.005 ? eur(applied) : "—"}</td>
                  <td className="mono" style={{ textAlign: "right" }}>{eur(c.base)}</td>
                  <td className="mono" style={{ textAlign: "right", color: color(c.pendingAfter) }}>{c.pendingAfter ? eur(c.pendingAfter) : "—"}</td>
                </tr>
              );
            })}
          </tbody>
        </table></div>
      </div>

      <div className="panel" style={{ marginBottom: 16 }}>
        <div className="panel-head"><div className="panel-title">Si vendieras hoy cada posición entera</div></div>
        <div style={{ fontSize: 12, color: "var(--muted)", marginBottom: 10, lineHeight: 1.5 }}>
          Resultado fiscal en euros con el precio actual y el cambio de hoy, sumando las pérdidas aplazadas que se liberarían. Las marcadas con ⚠ tienen compras de hace menos de dos meses: si vendes solo una parte, o recompras antes de que pasen dos meses, la pérdida se aplaza.
        </div>
        <div className="table-wrap"><table>
          <thead><tr><th>Ticker</th><th style={{ textAlign: "right" }}>Acciones</th><th style={{ textAlign: "right" }}>Coste fiscal</th><th style={{ textAlign: "right" }}>Valor hoy</th><th style={{ textAlign: "right" }}>Pérdida aplazada</th><th style={{ textAlign: "right" }}>Resultado si vendes</th></tr></thead>
          <tbody>
            {sellRows.map((b) => (
              <tr key={b.ticker}>
                <td className="mono">{b.ticker}{b.recentBuy ? " ⚠" : ""}{ETC_TICKERS.has(b.ticker) ? <div style={{ fontSize: 11, color: "var(--muted)" }}>capital mobiliario</div> : null}</td>
                <td className="mono" style={{ textAlign: "right" }}>{num(b.qty, 0)}</td>
                <td className="mono" style={{ textAlign: "right" }}>{eur(b.costEur)}</td>
                <td className="mono" style={{ textAlign: "right" }}>{b.hasPrice ? eur(b.valueEur) : "sin precio"}</td>
                <td className="mono" style={{ textAlign: "right" }}>{b.pendingDeferredEur ? eur(b.pendingDeferredEur) : "—"}</td>
                <td className="mono" style={{ textAlign: "right", color: color(b.ifSoldEur) }}>{eur(b.ifSoldEur)}</td>
              </tr>
            ))}
          </tbody>
        </table></div>
      </div>

      {result.pendingDeferred.length > 0 && (
        <div className="panel" style={{ marginBottom: 16 }}>
          <div className="panel-head"><div className="panel-title">Pérdidas aplazadas por la regla de los dos meses</div></div>
          <div className="table-wrap"><table>
            <thead><tr><th>Ticker</th><th>Venta con pérdida</th><th>La bloquean las compradas el</th><th style={{ textAlign: "right" }}>Acciones</th><th style={{ textAlign: "right" }}>Pérdida aplazada</th></tr></thead>
            <tbody>
              {result.pendingDeferred.map((d, i) => (
                <tr key={i}>
                  <td className="mono">{d.ticker}</td><td className="mono">{d.saleDate}</td><td className="mono">{d.blockerDate}</td>
                  <td className="mono" style={{ textAlign: "right" }}>{num(d.qty, 0)}</td>
                  <td className="mono" style={{ textAlign: "right", color: "var(--loss)" }}>{eur(d.eur)}</td>
                </tr>
              ))}
            </tbody>
          </table></div>
          <div style={{ fontSize: 12, color: "var(--muted)", marginTop: 8 }}>Se computan cuando vendas esas acciones (y no recompres en los dos meses siguientes).</div>
        </div>
      )}

      {(missingMv.length > 0 || otherWarnings.length > 0) && (
        <div className="panel" style={{ marginBottom: 16 }}>
          <div className="panel-head"><div className="panel-title">Avisos</div></div>
          {missingMv.length > 0 && (
            <>
              <div style={{ fontSize: 12, color: "var(--muted)", marginBottom: 8 }}>
                Asignaciones sin precio de mercado del día: se calculan con el criterio alternativo hasta que lo completes.
              </div>
              <div className="table-wrap"><table>
                <thead><tr><th>Ticker</th><th>Fecha</th><th style={{ textAlign: "right" }}>Strike</th><th>Precio de mercado ese día</th><th></th></tr></thead>
                <tbody>
                  {missingMv.map((w) => (
                    <tr key={w.optionId}>
                      <td className="mono">{w.ticker}</td><td className="mono">{w.date}</td>
                      <td className="mono" style={{ textAlign: "right" }}>{numFree(w.strike)}</td>
                      <td><input className="price-input" style={{ width: 110 }} value={mvEdits[w.optionId] || ""} onChange={(e) => setMvEdits({ ...mvEdits, [w.optionId]: e.target.value })} placeholder="cierre" /></td>
                      <td><button className="btn btn-ghost" style={{ padding: "4px 10px", fontSize: 12 }} disabled={saving === w.optionId} onClick={() => saveMv(w.optionId)}>{saving === w.optionId ? "Guardando…" : "Guardar"}</button></td>
                    </tr>
                  ))}
                </tbody>
              </table></div>
            </>
          )}
          {otherWarnings.map((w, i) => <div key={i} style={{ fontSize: 12, color: "var(--muted)", marginTop: 6 }}>• {w.text}</div>)}
        </div>
      )}

      <div className="panel">
        <div className="panel-head">
          <div className="panel-title">Operaciones de {year}{kindFilter !== "all" ? ` · ${KIND_LABEL[kindFilter]}` : ""}</div>
          {kindFilter !== "all" && <button className="btn btn-ghost" style={{ padding: "4px 10px", fontSize: 12 }} onClick={() => setKindFilter("all")}>Ver todas</button>}
        </div>
        <div className="table-wrap table-scroll"><table>
          <thead><tr><th>Fecha</th><th>Tipo</th><th>Ticker</th><th>Detalle</th><th style={{ textAlign: "right" }}>Divisa original</th><th style={{ textAlign: "right" }}>Euros</th></tr></thead>
          <tbody>
            {events.map((e, i) => (
              <tr key={i}>
                <td className="mono" style={{ fontSize: 12 }}>{e.date}</td>
                <td style={{ fontSize: 12, color: "var(--muted)" }}>{e.rcm ? "Venta de ETC (capital mobiliario)" : KIND_LABEL[e.kind] || e.kind}</td>
                <td className="mono">{e.ticker}</td>
                <td style={{ fontSize: 12 }}>{e.desc}</td>
                <td className="mono" style={{ textAlign: "right", fontSize: 12 }}>{num(e.native)} {e.currency}</td>
                <td className="mono" style={{ textAlign: "right", color: color(e.eur) }}>{eur(e.eur)}</td>
              </tr>
            ))}
          </tbody>
        </table></div>
      </div>
    </>
  );
}
