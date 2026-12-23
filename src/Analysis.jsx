import { useEffect, useMemo, useRef, useState } from "react";
import { Plus, X, Trash2, ArrowLeft, RefreshCw } from "lucide-react";
import { supabase } from "./supabaseClient";
const fmtDec = (n, d = 2) => Number(n).toLocaleString("es-ES", { useGrouping: "always", minimumFractionDigits: d, maximumFractionDigits: d });

const FINNHUB_KEY = import.meta.env.VITE_FINNHUB_API_KEY;

async function fetchQuote(ticker) {
  const res = await fetch(`https://finnhub.io/api/v1/quote?symbol=${encodeURIComponent(ticker)}&token=${FINNHUB_KEY}`);
  if (!res.ok) throw new Error(`HTTP ${res.status} al consultar ${ticker}`);
  const data = await res.json();
  if (data.c == null || data.c === 0) throw new Error(`Finnhub respondió sin cotización para ${ticker} (c=${data.c})`);
  return data.c;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const fmtNum = (n, digits = 2) => {
  if (n == null || Number.isNaN(n)) return "—";
  return n.toLocaleString("es-ES", { useGrouping: "always", minimumFractionDigits: digits, maximumFractionDigits: digits });
};
const fmtPct = (n, digits = 2) => (n == null || Number.isNaN(n)) ? "—" : `${fmtDec(n, digits)}%`;

// ---------- fórmulas (verificadas contra la hoja de referencia del usuario) ----------
// Tasa de crecimiento anual compuesta (CAGR) del beneficio, usando el PRIMER y el ÚLTIMO año CON
// beneficio positivo dentro del histórico (saltándose años de pérdidas intermedios, si los hay —
// un CAGR entre un número negativo y uno positivo no significa nada matemáticamente coherente).
// ---------- detector de "trampas de valor" (5 filtros) ----------
// Cada filtro devuelve {available, triggered, detail} — available=false si faltan datos para
// calcularlo, en vez de dar un falso "todo bien".
function detectValueTraps(years, wacc) {
  const checks = [];
  if (years.length === 0) return checks;
  const last = years[years.length - 1];

  // 1) Payout Ratio: dividendo / BPA. >80% aviso, >100% aviso fuerte.
  const bpaLast = last.shares ? (last.profit ?? 0) / last.shares : null;
  if (last.dividend_per_share != null && bpaLast != null && bpaLast > 0) {
    const payout = (last.dividend_per_share / bpaLast) * 100;
    checks.push({
      id: "payout", label: "Payout Ratio", available: true,
      triggered: payout > 80, severe: payout > 100,
      detail: `${fmtDec(payout, 0)}% del beneficio se destina a dividendo`,
      reminder: "Razonable: por debajo del 60-70% suele ser sostenible. Por encima del 80%, vigilar; por encima del 100%, la empresa reparte más de lo que gana — el recorte de dividendo puede estar cerca.",
    });
  } else {
    checks.push({ id: "payout", label: "Payout Ratio", available: false, detail: "Falta dividendo o beneficio positivo" });
  }

  // 2) Tendencia de márgenes (bruto y operativo) en los últimos 5 años.
  const last5 = years.slice(-5).filter((y) => y.revenue != null && y.revenue > 0);
  if (last5.length >= 3) {
    const grossMargins = last5.map((y) => (y.gross_profit != null ? (y.gross_profit / y.revenue) * 100 : null)).filter((v) => v != null);
    const opMargins = last5.map((y) => (y.ebit != null ? (y.ebit / y.revenue) * 100 : null)).filter((v) => v != null);
    const isDecreasing = (arr) => arr.length >= 3 && arr[arr.length - 1] < arr[0] && arr.every((v, i) => i === 0 || v <= arr[i - 1] + 0.5); // tolera pequeños repuntes
    const grossDown = isDecreasing(grossMargins);
    const opDown = isDecreasing(opMargins);
    checks.push({
      id: "margins", label: "Tendencia de márgenes", available: grossMargins.length >= 3 || opMargins.length >= 3,
      triggered: grossDown || opDown, severe: grossDown && opDown,
      detail: `Margen bruto: ${grossMargins.map((v) => fmtDec(v, 0) + "%").join(" → ")} · Margen operativo: ${opMargins.map((v) => fmtDec(v, 0) + "%").join(" → ")}`,
      reminder: "Razonable: márgenes estables o creciendo. Una caída puntual de un año no es grave; una caída sostenida y constante varios años seguidos sí indica que la empresa pierde poder de fijación de precios frente a la competencia.",
    });
  } else {
    checks.push({ id: "margins", label: "Tendencia de márgenes", available: false, detail: "Faltan Ingresos totales de al menos 3 años" });
  }

  // 3) Flujo de Caja Libre vs Beneficio Neto.
  const withFcf = years.filter((y) => y.operating_cash_flow != null && y.capex != null && y.profit != null).slice(-3);
  if (withFcf.length >= 2) {
    const first = withFcf[0], lastY = withFcf[withFcf.length - 1];
    const fcfFirst = first.operating_cash_flow - first.capex;
    const fcfLast = lastY.operating_cash_flow - lastY.capex;
    const profitFlatOrUp = lastY.profit >= first.profit * 0.95;
    const fcfDown = fcfLast < fcfFirst || fcfLast < 0;
    checks.push({
      id: "fcf", label: "FCF vs Beneficio Neto", available: true,
      triggered: profitFlatOrUp && fcfDown, severe: fcfLast < 0,
      detail: `FCF: ${fmtNum(fcfFirst, 0)} → ${fmtNum(fcfLast, 0)} · Beneficio: ${fmtNum(first.profit, 0)} → ${fmtNum(lastY.profit, 0)}`,
      reminder: "Razonable: el FCF debería moverse más o menos en línea con el beneficio neto. Si el beneficio se mantiene o sube pero el FCF cae o se vuelve negativo, el beneficio contable puede no estar reflejando caja real.",
    });
  } else {
    checks.push({ id: "fcf", label: "FCF vs Beneficio Neto", available: false, detail: "Faltan Flujo de caja operativo y CapEx de al menos 2 años" });
  }

  // 4) Deuda Neta / EBITDA.
  if (last.total_debt != null && last.ebitda != null && last.ebitda > 0) {
    const netDebt = last.total_debt - (last.cash || 0);
    const ratio = netDebt / last.ebitda;
    checks.push({
      id: "debt", label: "Deuda Neta / EBITDA", available: true,
      triggered: ratio > 3, severe: ratio > 4,
      detail: `${fmtDec(ratio, 1)}x`,
      reminder: "Razonable: por debajo de 2x es cómodo; entre 2x y 3x, aceptable según el sector (las utilities o telecos suelen aguantar más deuda que una tecnológica). Por encima de 3-4x, la empresa está muy apalancada y una subida de tipos le puede hacer mucho daño.",
    });
  } else {
    checks.push({ id: "debt", label: "Deuda Neta / EBITDA", available: false, detail: "Faltan Deuda total y EBITDA" });
  }

  // 5) ROIC < WACC (aproximado con el ROC de la Fórmula Mágica, comparado con un WACC asumido).
  const r = computeYearRatios(last, null);
  const waccUsed = wacc != null ? wacc : 9; // 9% por defecto, asunción razonable si no se especifica
  if (r.roc != null) {
    checks.push({
      id: "roic", label: "ROIC < WACC", available: true,
      triggered: r.roc < waccUsed, severe: r.roc < 0,
      detail: `ROC≈${fmtDec(r.roc, 1)}% vs WACC asumido ${waccUsed}%`,
      reminder: "Razonable: que el ROC/ROIC esté claramente por encima del coste de capital (aquí, un 9% asumido). Si está por debajo, la empresa destruye valor cada vez que reinvierte un euro; si es negativo, la señal es aún más grave.",
    });
  } else {
    checks.push({ id: "roic", label: "ROIC < WACC", available: false, detail: "Falta EBIT o balance del último año" });
  }

  return checks;
}

function computeGrowthRate(years) {
  const positive = years.filter((y) => y.profit != null && y.profit > 0);
  if (positive.length < 2) return null;
  const first = positive[0], last = positive[positive.length - 1];
  const n = last.year - first.year;
  if (n <= 0) return null;
  return (Math.pow(last.profit / first.profit, 1 / n) - 1) * 100; // en %, ej. 12 = 12%
}

function computeYearRatios(y, growthRate) {
  const ac = y.current_assets || 0, anc = y.non_current_assets || 0;
  const pc = y.current_liabilities || 0, pnc = y.non_current_liabilities || 0;
  const intang = y.intangibles || 0, shares = y.shares || 0;
  const profit = y.profit ?? 0, ebit = y.ebit;
  // La capitalización se calcula, no se guarda directamente: acciones × cotización de cierre de
  // ese año fiscal (normalmente 31 de diciembre) — o, para "AHORA", acciones × precio en vivo.
  const cap = (shares && y.year_end_price != null) ? shares * y.year_end_price
    : (y.market_cap != null ? y.market_cap : null); // market_cap: solo para la columna "AHORA" (precio en vivo)

  const fondoManiobra = pc ? ac / pc : null;
  const pctDeuda = (ac + anc) ? ((pc + pnc) / (ac + anc)) * 100 : null;
  const acMenosPasivos = ac - pc - pnc;
  const valorContableSin = shares ? (ac + anc - pc - pnc - intang) / shares : null;
  const valorContableCon = shares ? (ac + anc - pc - pnc) / shares : null;
  const per = (cap != null && profit) ? cap / profit : null;
  const cotizacionPER10 = shares ? (profit / shares) * 10 : null;
  // Número de Graham: √(22.5 × BPA × Valor contable por acción). Solo tiene sentido con beneficio
  // y valor contable positivos (si alguno es negativo o cero, la raíz no da un precio real).
  const bpa = shares ? profit / shares : null;
  const grahamNumber = (bpa != null && bpa > 0 && valorContableSin != null && valorContableSin > 0)
    ? Math.sqrt(22.5 * bpa * valorContableSin)
    : null;
  // Fórmula de Graham modificada (para crecimiento): BPA × (8,5 + 2g), donde g es el % de
  // crecimiento anual esperado (aquí, el histórico calculado). 8,5 es el PER que Graham
  // consideraba justo para una empresa que no crece nada.
  const grahamGrowth = (bpa != null && bpa > 0 && growthRate != null && growthRate > 0)
    ? bpa * (8.5 + 2 * growthRate)
    : null;
  // Misma fórmula, pero con la "g" capada a un máximo del 12% — para suavizar el efecto de
  // años de crecimiento puntualmente muy altos (y poco sostenibles) sobre el precio resultante.
  const grahamGrowthSmoothed = (bpa != null && bpa > 0 && growthRate != null && growthRate > 0)
    ? bpa * (8.5 + 2 * Math.min(growthRate, 12))
    : null;
  // Ratio PEG (Peter Lynch): PER / % de crecimiento anual del beneficio. PEG=1 se considera
  // "precio justo" para lo que crece; por debajo de 1, potencialmente barata; por encima, cara.
  const pegRatio = (per != null && per > 0 && growthRate != null && growthRate > 0)
    ? per / growthRate
    : null;
  const nwc = ac - pc;
  const netFixedAssets = anc - intang;
  const roc = (ebit != null && (nwc + netFixedAssets) !== 0) ? (ebit / (nwc + netFixedAssets)) * 100 : null;
  const ev = (cap != null) ? cap + pc + pnc - ac : null;
  const earningsYield = (ebit != null && ev) ? (ebit / ev) * 100 : null;
  const medias = (roc != null && earningsYield != null) ? (roc + earningsYield) / 2 : null;

  return { cap, fondoManiobra, pctDeuda, acMenosPasivos, valorContableSin, valorContableCon, per, cotizacionPER10, grahamNumber, grahamGrowth, grahamGrowthSmoothed, pegRatio, roc, earningsYield, medias, bpa };
}

// ---------- criterios de cribado por "estilo de inversor" ----------
// Cada función recibe los años ordenados (asc) + los ratios del último año + del precio actual
// ("ahora"), y devuelve una lista de comprobaciones {label, pass, detail}.
const INVESTORS = [
  { id: "graham", label: "Benjamin Graham (inversor defensivo)" },
  { id: "greenblatt", label: "Joel Greenblatt (Fórmula Mágica)" },
  { id: "greenblatt_modified", label: "Fórmula Mágica modificada (ROIC + Precio/FCF)" },
  { id: "greenblatt_combined", label: "Fórmula Mágica combinada (ROC + Earnings Yield + Precio/FCF)" },
  { id: "piotroski", label: "Piotroski (F-Score simplificado)" },
  { id: "buffett", label: "Warren Buffett (calidad + poca deuda)" },
  { id: "dalio", label: "Ray Dalio (ciclo económico)" },
];

// Ray Dalio no criba por fundamentales de la empresa — su enfoque es de ciclo económico y clase de
// activo. Esta lectura es una interpretación macro (no un hecho objetivo como los ratios de Graham)
// y hay que revisarla de vez en cuando, porque el ciclo cambia. Última revisión: septiembre 2026.
const CURRENT_CYCLE = {
  label: "Reflación — crecimiento e inflación ambos elevados",
  updated: "septiembre 2026",
  summary: "Crecimiento resistente pero inflación aún por encima del objetivo de la Fed (~3-3.4%), con la Fed en modo cauto (más cerca de mantener/subir que de bajar tipos).",
  favored: ["Energía", "Materiales", "Financieras", "Industriales"],
  caution: ["Inmobiliario", "Utilities"],
};

function evaluateGraham(years, nowRatios, livePrice) {
  if (years.length === 0) return [];
  const last = years[years.length - 1];
  const lastR = computeYearRatios(last);
  const checks = [];
  checks.push({ label: "Ratio corriente ≥ 2", pass: lastR.fondoManiobra != null && lastR.fondoManiobra >= 2, detail: fmtNum(lastR.fondoManiobra, 2) });
  const allProfitable = years.every((y) => (y.profit ?? 0) > 0);
  checks.push({ label: `Beneficio positivo todos los años (${years.length})`, pass: allProfitable, detail: allProfitable ? "sí" : "no" });
  const capitalCirculante = (last.current_assets || 0) - (last.current_liabilities || 0);
  const deudaOk = (last.non_current_liabilities || 0) < capitalCirculante;
  checks.push({ label: "Deuda largo plazo < capital circulante", pass: deudaOk, detail: `${fmtNum(last.non_current_liabilities || 0, 0)} vs ${fmtNum(capitalCirculante, 0)}` });
  const per = nowRatios?.per ?? lastR.per;
  checks.push({ label: "PER ≤ 15", pass: per != null && per > 0 && per <= 15, detail: fmtNum(per, 2) });
  const pb = (livePrice != null && lastR.valorContableCon) ? livePrice / lastR.valorContableCon : null;
  const grahamNumber = (per != null && pb != null) ? per * pb : null;
  checks.push({ label: "PER × P/VC ≤ 22.5 (Número de Graham)", pass: grahamNumber != null && grahamNumber > 0 && grahamNumber <= 22.5, detail: fmtNum(grahamNumber, 1) });
  checks.push({ label: "Paga dividendo", pass: (last.dividend_per_share || 0) > 0, detail: fmtNum(last.dividend_per_share || 0, 2) });
  return checks;
}

function evaluatePiotroski(years) {
  if (years.length < 2) return [{ label: "Hacen falta al menos 2 años guardados", pass: false, detail: "—" }];
  const y1 = years[years.length - 2], y2 = years[years.length - 1]; // año anterior, último año
  const totalAssets2 = (y2.current_assets || 0) + (y2.non_current_assets || 0);
  const roa = totalAssets2 ? (y2.profit || 0) / totalAssets2 : null;
  const r1 = computeYearRatios(y1), r2 = computeYearRatios(y2);
  const checks = [
    { label: "ROA positivo", pass: roa != null && roa > 0, detail: fmtPct((roa || 0) * 100, 1) },
    { label: "Beneficio mejora vs año anterior", pass: (y2.profit || 0) > (y1.profit || 0), detail: `${fmtNum(y1.profit || 0, 0)} → ${fmtNum(y2.profit || 0, 0)}` },
    { label: "Ratio corriente mejora", pass: (r2.fondoManiobra || 0) > (r1.fondoManiobra || 0), detail: `${fmtNum(r1.fondoManiobra, 2)} → ${fmtNum(r2.fondoManiobra, 2)}` },
    { label: "% deuda sobre activos baja", pass: (r2.pctDeuda ?? 100) < (r1.pctDeuda ?? 100), detail: `${fmtNum(r1.pctDeuda, 1)}% → ${fmtNum(r2.pctDeuda, 1)}%` },
    { label: "No hay dilución (nº acciones no sube)", pass: (y2.shares || 0) <= (y1.shares || 0), detail: `${fmtNum(y1.shares || 0, 0)} → ${fmtNum(y2.shares || 0, 0)}` },
    { label: "Beneficio por acción mejora", pass: (y1.shares && y2.shares) ? (y2.profit / y2.shares) > (y1.profit / y1.shares) : false, detail: "" },
  ];
  return checks;
}

function evaluateBuffett(years, nowRatios) {
  if (years.length === 0) return [];
  const last = years[years.length - 1];
  const r = nowRatios ?? computeYearRatios(last);
  const equity = (last.current_assets || 0) + (last.non_current_assets || 0) - (last.current_liabilities || 0) - (last.non_current_liabilities || 0);
  const roe = equity ? ((last.profit || 0) / equity) * 100 : null;
  const profitGrowing = years.length >= 3 ? (last.profit || 0) > (years[0].profit || 0) : null;
  return [
    { label: "ROE ≥ 15%", pass: roe != null && roe >= 15, detail: fmtPct(roe, 1) },
    { label: "% deuda sobre activos < 40%", pass: r.pctDeuda != null && r.pctDeuda < 40, detail: fmtPct(r.pctDeuda, 1) },
    { label: `Beneficio creciente (vs ${years[0]?.year ?? "—"})`, pass: profitGrowing === true, detail: profitGrowing == null ? "faltan años" : (profitGrowing ? "sí" : "no") },
  ];
}

function evaluateInvestor(investorId, years, nowRatios, livePrice) {
  switch (investorId) {
    case "graham": return evaluateGraham(years, nowRatios, livePrice);
    case "piotroski": return evaluatePiotroski(years);
    case "buffett": return evaluateBuffett(years, nowRatios);
    default: return [];
  }
}

export default function Analysis({ session }) {
  const userId = session.user.id;
  const [companies, setCompanies] = useState([]);
  const [years, setYears] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [investorFilter, setInvestorFilter] = useState("");
  const [showShoppingList, setShowShoppingList] = useState(false);
  const [allYears, setAllYears] = useState({}); // companyId -> [años]
  const [allPrices, setAllPrices] = useState({}); // companyId -> precio en vivo
  const [screeningLoading, setScreeningLoading] = useState(false);
  const [livePrice, setLivePrice] = useState(null);
  const [showAllYears, setShowAllYears] = useState(false);
  const cardsRef = useRef(null);
  const [cardsHeight, setCardsHeight] = useState(0);
  const [priceLoading, setPriceLoading] = useState(false);
  const [showAddCompany, setShowAddCompany] = useState(false);
  const [showAddYear, setShowAddYear] = useState(false);
  const [editingCompany, setEditingCompany] = useState(false);

  useEffect(() => { loadCompanies(); }, []);
  useEffect(() => { if (selectedId) { loadYears(selectedId); setLivePrice(null); setShowAllYears(false); } }, [selectedId]);

  useEffect(() => {
    if (!cardsRef.current) return;
    const el = cardsRef.current;
    const update = () => setCardsHeight(el.offsetHeight);
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [selectedId]);

  async function loadCompanies() {
    setLoading(true);
    setError("");
    const { data, error: err } = await supabase.from("company_analysis").select("*").order("ticker");
    if (err) setError(err.message);
    setCompanies(data || []);
    setLoading(false);
  }

  async function loadYears(companyId) {
    const { data, error: err } = await supabase.from("company_analysis_years").select("*").eq("company_id", companyId).order("year");
    if (err) setError(err.message);
    setYears(data || []);
  }

  // Carga TODOS los años de TODAS las empresas de una vez (hace falta para poder cribar).
  async function loadAllYearsForScreening() {
    setScreeningLoading(true);
    const { data, error: err } = await supabase.from("company_analysis_years").select("*").order("year");
    if (err) { setError(err.message); setScreeningLoading(false); return; }
    const grouped = {};
    for (const row of data || []) {
      if (!grouped[row.company_id]) grouped[row.company_id] = [];
      grouped[row.company_id].push(row);
    }
    setAllYears(grouped);
    setScreeningLoading(false);
  }

  async function refreshAllPrices() {
    if (!FINNHUB_KEY) { setError("Falta configurar VITE_FINNHUB_API_KEY en Vercel."); return; }
    setScreeningLoading(true);
    setError("");
    const prices = {};
    const failures = [];
    for (const c of companies) {
      let done = false;
      for (let attempt = 0; attempt < 2 && !done; attempt++) {
        try {
          prices[c.id] = await fetchQuote(c.ticker);
          done = true;
        } catch (e) {
          if (attempt === 0 && String(e.message).startsWith("HTTP 429")) {
            // Límite de peticiones alcanzado: esperamos más y reintentamos una vez esta misma empresa.
            await sleep(4000);
          } else {
            failures.push(`${c.ticker}: ${e.message}`);
          }
        }
      }
      // Espaciamos las llamadas para no chocar con el límite de la API gratuita de Finnhub (60/min = 1/seg).
      await sleep(1100);
    }
    setAllPrices((prev) => ({ ...prev, ...prices }));
    setScreeningLoading(false);
    if (failures.length > 0) {
      console.warn("Precios que no se pudieron actualizar:", failures);
      setError(`No se pudo actualizar el precio de ${failures.length} empresa(s): ${failures.join(" · ")}`);
    }
  }

  const selected = companies.find((c) => c.id === selectedId);

  async function refreshPrice() {
    if (!selected) return;
    if (!FINNHUB_KEY) { setError("Falta configurar VITE_FINNHUB_API_KEY en Vercel para traer el precio en vivo."); return; }
    setPriceLoading(true);
    try {
      const p = await fetchQuote(selected.ticker);
      setLivePrice(p);
    } catch (e) {
      setError(e.message);
    }
    setPriceLoading(false);
  }

  async function addCompany(data) {
    setError("");
    const row = { user_id: userId, ticker: data.ticker.toUpperCase().trim(), company_name: data.company_name || null, sector: data.sector || null, currency: data.currency || "USD", target1: null, target2: null, sell1: null };
    const { data: inserted, error: err } = await supabase.from("company_analysis").insert(row).select().single();
    if (err) { setError(err.message); return; }
    setCompanies((prev) => [...prev, inserted].sort((a, b) => a.ticker.localeCompare(b.ticker)));
    setSelectedId(inserted.id);
    setShowAddCompany(false);
  }

  async function deleteCompany(id) {
    if (!confirm("¿Borrar esta empresa y todos sus años guardados?")) return;
    await supabase.from("company_analysis_years").delete().eq("company_id", id);
    await supabase.from("company_analysis").delete().eq("id", id);
    setCompanies((prev) => prev.filter((c) => c.id !== id));
    if (selectedId === id) setSelectedId(null);
  }

  async function updateCompany(id, patch) {
    setError("");
    const { data: updated, error: err } = await supabase.from("company_analysis").update(patch).eq("id", id).select().single();
    if (err) { setError(err.message); return; }
    setCompanies((prev) => prev.map((c) => (c.id === id ? updated : c)));
  }

  async function addYear(data) {
    setError("");
    const row = { user_id: userId, company_id: selectedId, ...data };
    const { data: inserted, error: err } = await supabase.from("company_analysis_years").insert(row).select().single();
    if (err) { setError(err.message); return; }
    setYears((prev) => [...prev, inserted].sort((a, b) => a.year - b.year));
    setShowAddYear(false);
  }

  async function deleteYear(id) {
    await supabase.from("company_analysis_years").delete().eq("id", id);
    setYears((prev) => prev.filter((y) => y.id !== id));
  }

  // ---------- columna "AHORA" ----------
  const latestYear = years.length > 0 ? years[years.length - 1] : null;
  const growthRate = useMemo(() => computeGrowthRate(years), [years]);
  const valueTraps = useMemo(() => detectValueTraps(years, selected?.wacc_override), [years, selected]);
  const nowData = useMemo(() => {
    if (!latestYear) return null;
    const shares = latestYear.shares || 0;
    const price = livePrice;
    const cap = price != null ? shares * price : null;
    const profit = selected?.ttm_profit ?? latestYear.profit;
    const ebit = selected?.ttm_ebit ?? latestYear.ebit;
    return computeYearRatios({ ...latestYear, profit, ebit, year_end_price: null, market_cap: cap }, growthRate);
  }, [latestYear, livePrice, selected, growthRate]);

  if (loading) return <div className="empty">Cargando análisis…</div>;

  return (
    <div className="panel">
      {error && <div className="error-banner" style={{ marginBottom: 14 }}>{error}</div>}

      {!selected ? (
        <>
          <div className="panel-head">
            <div className="panel-title">Análisis de empresas</div>
            <button className="btn btn-gold" style={{ padding: "6px 12px", fontSize: 13 }} onClick={() => setShowAddCompany(true)}><Plus size={14} /> Nueva empresa</button>
          </div>

          {companies.length > 0 && (
            <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", marginBottom: 18 }}>
              <div className="field" style={{ minWidth: 260 }}>
                <div className="field-label">Criba por criterios de inversor</div>
                <select
                  value={investorFilter}
                  onChange={(e) => { setInvestorFilter(e.target.value); setShowShoppingList(false); if (e.target.value) loadAllYearsForScreening(); }}
                >
                  <option value="">— Ninguno (ver todas) —</option>
                  {INVESTORS.map((inv) => <option key={inv.id} value={inv.id}>{inv.label}</option>)}
                </select>
              </div>
              <button
                className={`btn ${showShoppingList ? "btn-gold" : "btn-ghost"}`}
                style={{ padding: "8px 12px", fontSize: 13, marginTop: 18 }}
                onClick={() => { setShowShoppingList((v) => !v); setInvestorFilter(""); }}
              >
                Lista de la compra
              </button>
              {(investorFilter || showShoppingList) && (
                <button className="btn btn-ghost" style={{ padding: "8px 12px", fontSize: 13, marginTop: 18 }} onClick={refreshAllPrices} disabled={screeningLoading}>
                  <RefreshCw size={14} /> {screeningLoading ? "Actualizando…" : "Actualizar precios (todas)"}
                </button>
              )}
            </div>
          )}

          {companies.length === 0 ? <div className="empty">Aún no has añadido ninguna empresa</div> : showShoppingList ? (
            <ShoppingList companies={companies} allPrices={allPrices} onSelect={setSelectedId} />
          ) : !investorFilter ? (
            <div className="cards">
              {companies.map((c) => {
                const missingTarget = c.target1 == null && c.target2 == null && c.sell1 == null;
                return (
                  <div key={c.id} className="card" style={{ cursor: "pointer", position: "relative" }} onClick={() => setSelectedId(c.id)}>
                    {missingTarget && (
                      <span
                        title="Sin ningún precio objetivo puesto todavía"
                        style={{ position: "absolute", top: 10, right: 10, width: 9, height: 9, borderRadius: "50%", background: "var(--loss)" }}
                      />
                    )}
                    <div className="card-label">{c.ticker}</div>
                    <div className="card-value" style={{ fontSize: 16 }}>{c.company_name || "—"}</div>
                    <div className="card-sub">{c.currency}</div>
                  </div>
                );
              })}
            </div>
          ) : investorFilter === "dalio" ? (
            <DalioPanel companies={companies} onSelect={setSelectedId} />
          ) : investorFilter === "greenblatt" || investorFilter === "greenblatt_modified" || investorFilter === "greenblatt_combined" ? (
            <MagicFormulaPanel
              companies={companies}
              allYears={allYears}
              allPrices={allPrices}
              variant={investorFilter === "greenblatt_modified" ? "modified" : investorFilter === "greenblatt_combined" ? "combined" : "original"}
              onSelect={setSelectedId}
            />
          ) : (
            <ScreeningList
              companies={companies}
              allYears={allYears}
              allPrices={allPrices}
              investorFilter={investorFilter}
              onSelect={setSelectedId}
            />
          )}
        </>
      ) : (
        <>
          <div className="panel-head">
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <button className="icon-btn" style={{ color: "var(--muted)" }} onClick={() => setSelectedId(null)}><ArrowLeft size={18} /></button>
              <div>
                <div className="panel-title">{selected.ticker} {selected.company_name ? `— ${selected.company_name}` : ""}</div>
              </div>
            </div>
            <div style={{ display: "flex", gap: 8 }}>
              <button className="btn btn-ghost" style={{ padding: "6px 12px", fontSize: 13 }} onClick={refreshPrice} disabled={priceLoading}>
                <RefreshCw size={14} /> {priceLoading ? "Buscando…" : "Precio en vivo"}
              </button>
              <button className="btn btn-gold" style={{ padding: "6px 12px", fontSize: 13 }} onClick={() => setShowAddYear(true)}><Plus size={14} /> Año</button>
              <button className="icon-btn" style={{ color: "var(--loss)" }} onClick={() => deleteCompany(selected.id)}><Trash2 size={16} /></button>
            </div>
          </div>

          <CompanyDescription value={selected.description} onSave={(v) => updateCompany(selected.id, { description: v })} />

          {/* objetivos */}
          <div
            className="cards"
            ref={cardsRef}
            style={{ marginBottom: 0, position: "sticky", top: 0, zIndex: 20, background: "var(--panel)", paddingTop: 8, paddingBottom: 12 }}
          >
            <TargetCard label="Precio ahora" value={livePrice} currency={selected.currency} editable={false} />
            <TargetCard label="Objetivo 1" value={selected.target1} currency={selected.currency} onSave={(v) => updateCompany(selected.id, { target1: v })} note={selected.target1_note} onSaveNote={(n) => updateCompany(selected.id, { target1_note: n })} />
            <TargetCard label="Objetivo 2" value={selected.target2} currency={selected.currency} onSave={(v) => updateCompany(selected.id, { target2: v })} note={selected.target2_note} onSaveNote={(n) => updateCompany(selected.id, { target2_note: n })} />
            <TargetCard label="Venta 1" value={selected.sell1} currency={selected.currency} onSave={(v) => updateCompany(selected.id, { sell1: v })} note={selected.sell1_note} onSaveNote={(n) => updateCompany(selected.id, { sell1_note: n })} />
            <div className="card">
              <div className="card-label">Sector</div>
              <select
                value={selected.sector || ""}
                onChange={(e) => updateCompany(selected.id, { sector: e.target.value || null })}
                style={{ marginTop: 4 }}
              >
                <option value="">— Sin especificar —</option>
                {SECTORS.map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
            </div>
          </div>

          {!selected.target1 && nowData && (nowData.grahamNumber != null || nowData.grahamGrowth != null) && (
            <div style={{ marginTop: 10, marginBottom: 8 }}>
              <button
                className="btn btn-ghost"
                style={{ padding: "6px 12px", fontSize: 12 }}
                onClick={() => {
                  const useGrowth = growthRate != null && growthRate >= 8 && nowData.grahamGrowth != null;
                  const value = useGrowth ? nowData.grahamGrowth : nowData.grahamNumber;
                  const formula = useGrowth ? "Fórmula de Graham modificada (crecimiento)" : "Número de Graham";
                  if (value == null) return;
                  updateCompany(selected.id, {
                    target1: Math.round(value * 100) / 100,
                    target1_note: `Sugerido automáticamente (${formula}${growthRate != null ? `, g=${fmtDec(growthRate, 1)}%` : ""}). Puedes cambiarlo cuando quieras.`,
                  });
                }}
              >
                Sugerir Objetivo 1 ({growthRate != null && growthRate >= 8 ? "Graham modificada, empresa en crecimiento" : "Número de Graham, empresa estable"})
              </button>
              <div style={{ fontSize: 11, color: "var(--muted)", marginTop: 4 }}>
                Se usa la Fórmula de Graham modificada si el crecimiento histórico del beneficio es ≥8%, o el Número de Graham si es menor — así siempre tienes al menos un precio objetivo de partida. Tú puedes poner otro distinto (Objetivo 2, Venta 1) o cambiarlo cuando quieras.
              </div>
            </div>
          )}

          {valueTraps.length > 0 && (() => {
            const triggeredSevere = valueTraps.filter((c) => c.available && c.severe);
            const triggeredMild = valueTraps.filter((c) => c.available && c.triggered && !c.severe);
            const anyTriggered = triggeredSevere.length > 0 || triggeredMild.length > 0;
            return (
              <div className="panel" style={{ marginTop: 14, marginBottom: 8, background: anyTriggered ? (triggeredSevere.length > 0 ? "#2A1414" : "#2A2410") : "var(--panel2)" }}>
                <div style={{ fontWeight: 700, marginBottom: 8, color: triggeredSevere.length > 0 ? "var(--loss)" : anyTriggered ? "var(--gold)" : "var(--gain)" }}>
                  {triggeredSevere.length > 0 ? "⚠️ Posible trampa de valor" : anyTriggered ? "Alguna señal de alerta" : "Sin señales de trampa de valor"}
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  {valueTraps.map((c) => (
                    <div key={c.id} style={{ fontSize: 12, display: "flex", gap: 8, alignItems: "baseline" }}>
                      <span style={{ minWidth: 18 }}>{!c.available ? "—" : c.severe ? "🔴" : c.triggered ? "🟡" : "🟢"}</span>
                      <span
                        style={{ fontWeight: 600, minWidth: 150, cursor: c.reminder ? "help" : undefined, textDecoration: c.reminder ? "underline dotted" : undefined }}
                        title={c.reminder}
                      >
                        {c.label}
                      </span>
                      <span style={{ color: "var(--muted)" }}>{c.detail}</span>
                    </div>
                  ))}
                </div>
              </div>
            );
          })()}

          {years.length === 0 ? <div className="empty" style={{ marginTop: 18 }}>Añade al menos un año para empezar a calcular los ratios</div> : (() => {
            const visibleYears = showAllYears ? years : years.slice(-8);
            const hiddenCount = years.length - visibleYears.length;
            return (
            <div style={{ marginTop: 18 }}>
              {hiddenCount > 0 && (
                <button className="btn btn-ghost" style={{ padding: "6px 12px", fontSize: 12, marginBottom: 8 }} onClick={() => setShowAllYears(true)}>
                  Ver los {hiddenCount} años anteriores también
                </button>
              )}
              {showAllYears && years.length > 8 && (
                <button className="btn btn-ghost" style={{ padding: "6px 12px", fontSize: 12, marginBottom: 8 }} onClick={() => setShowAllYears(false)}>
                  Mostrar solo los últimos 8 años
                </button>
              )}
              <div style={{ overflowX: "visible" }}>
                <table>
                  <thead>
                    <tr>
                      <th style={{ position: "sticky", top: cardsHeight, zIndex: 10, background: "var(--panel)", fontSize: 13 }}>
                        Métrica
                        <div style={{ fontWeight: 400, marginTop: 4, fontSize: 12 }}>Cotización cierre de año</div>
                      </th>
                      {visibleYears.map((y) => (
                        <th key={y.id} className="mono" style={{ position: "sticky", top: cardsHeight, zIndex: 10, background: "var(--panel)", fontSize: 15 }}>
                          <div>{y.year}</div>
                          <div style={{ fontWeight: 400, color: "var(--muted)", marginTop: 4, fontSize: 13 }}>{y.year_end_price != null ? fmtNum(y.year_end_price, 2) : "—"}</div>
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    <ComputedRow label="Valor contable (sin intang.)" years={visibleYears} calcKey="valorContableSin" nowData={nowData} decimals={2} trend="up" growthRate={growthRate} />
                    <ComputedRow label="PER" years={visibleYears} calcKey="per" nowData={nowData} decimals={2} growthRate={growthRate} />
                    <ComputedRow label="Cotización PER 10" years={visibleYears} calcKey="cotizacionPER10" nowData={nowData} decimals={2} growthRate={growthRate} />
                    <ComputedRow
                      label="Número de Graham" years={visibleYears} calcKey="grahamNumber" nowData={nowData} decimals={2} growthRate={growthRate}
                      tooltip="Precio máximo razonable según Benjamin Graham para el INVERSOR DEFENSIVO: √(22,5 × Beneficio por acción × Valor contable por acción). Mejor para empresas maduras, estables y con muchos activos tangibles (industriales, energéticas, bancos...). No tiene en cuenta el crecimiento futuro, así que penaliza a negocios de activos ligeros aunque sean buenos."
                    />
                    <ComputedRow
                      label="Graham modificada (crecimiento)" years={visibleYears} calcKey="grahamGrowth" nowData={nowData} decimals={2} growthRate={growthRate}
                      tooltip={`Precio razonable de Graham para empresas EN CRECIMIENTO: Beneficio por acción × (8,5 + 2×g), donde g es el % de crecimiento anual del beneficio (aquí, el histórico calculado sobre los años que tienes guardados${growthRate != null ? `: ${fmtDec(growthRate, 1)}%` : ""}). Mejor para negocios que crecen con fuerza y tienen poco activo tangible (tecnología, salud, farma). La "g" es una estimación basada en el pasado, no una garantía de futuro.`}
                    />
                    <ComputedRow
                      label="Graham modificada (crecimiento suavizado)" years={visibleYears} calcKey="grahamGrowthSmoothed" nowData={nowData} decimals={2} growthRate={growthRate}
                      tooltip={`Igual que la fórmula anterior, pero con la "g" limitada a un máximo del 12% (aunque el crecimiento histórico real${growthRate != null ? ` sea del ${fmtDec(growthRate, 1)}%` : " sea mayor"}). Sirve para no dejarte llevar por un crecimiento puntualmente muy alto y poco sostenible — compara las dos con el tiempo: si se separan mucho, es que el crecimiento histórico de la empresa está muy por encima de ese 12%.`}
                    />
                    <ComputedRow
                      label="Ratio PEG (Peter Lynch)" years={visibleYears} calcKey="pegRatio" nowData={nowData} decimals={2} growthRate={growthRate}
                      tooltip="PER dividido entre el % de crecimiento anual del beneficio. PEG = 1 se considera 'precio justo' para lo que crece; por debajo de 1, potencialmente barata para su crecimiento; por encima de 1, cara. Es un ratio (no un precio), y como la 'g' es una estimación, hay que tomarlo como una guía, no como una verdad absoluta. Útil para comparar empresas de crecimiento entre sí."
                    />
                    <ComputedRow label="Valor contable CON intang." years={visibleYears} calcKey="valorContableCon" nowData={nowData} decimals={2} trend="up" growthRate={growthRate} />
                    <RawRow label="Nº acciones" years={visibleYears} field="shares" onDelete={deleteYear} trend="down" />
                    <ComputedRow label="Capitalización" years={visibleYears} calcKey="cap" nowData={nowData} decimals={0} growthRate={growthRate} />
                    <RawRow label="Intangibles" years={visibleYears} field="intangibles" onDelete={deleteYear} trend="down" />
                    <RawRow label="Activo no corriente" years={visibleYears} field="non_current_assets" onDelete={deleteYear} muted />
                    <ComputedRow label="Fondo de maniobra" years={visibleYears} calcKey="fondoManiobra" nowData={nowData} decimals={2} thresholds={{ good: 1.5, bad: 1 }} growthRate={growthRate} />
                    <RawRow label="Activo corriente" years={visibleYears} field="current_assets" onDelete={deleteYear} />
                    <RawRow label="Pasivo no corriente" years={visibleYears} field="non_current_liabilities" onDelete={deleteYear} muted />
                    <ComputedRow label="% Deuda sobre activos" years={visibleYears} calcKey="pctDeuda" nowData={nowData} isPct growthRate={growthRate} />
                    <RawRow label="Pasivo corriente" years={visibleYears} field="current_liabilities" onDelete={deleteYear} />
                    <RawRow label="Beneficio" years={visibleYears} field="profit" onDelete={deleteYear} trend="up" />
                    <RawRow label="Dividendo/acción" years={visibleYears} field="dividend_per_share" decimals={2} onDelete={deleteYear} />
                    <RawRow label="EBIT" years={visibleYears} field="ebit" onDelete={deleteYear} trend="up" />
                    <ComputedRow
                      label="ROC (Fórmula Mágica)" years={visibleYears} calcKey="roc" nowData={nowData} isPct highlight growthRate={growthRate}
                      tooltip="Retorno sobre el Capital, de la Fórmula Mágica de Joel Greenblatt: EBIT / (Fondo de maniobra neto + Activos fijos netos). Mide cuánto beneficio genera la empresa por cada euro de capital que realmente necesita para operar el negocio — cuanto más alto, más eficiente es generando beneficios con poco capital."
                    />
                    <ComputedRow
                      label="Earnings Yield (Fórmula Mágica)" years={visibleYears} calcKey="earningsYield" nowData={nowData} isPct highlight growthRate={growthRate}
                      tooltip="Rentabilidad por beneficio, de la Fórmula Mágica de Greenblatt: EBIT / Valor de empresa (Capitalización + deudas − caja). Es como un PER invertido pero usando el valor de empresa en vez de solo la capitalización, así que sí tiene en cuenta la deuda. Cuanto más alto, más barata está la empresa en relación a lo que gana."
                    />
                    <ComputedRow
                      label="Media (Fórmula Mágica)" years={visibleYears} calcKey="medias" nowData={nowData} isPct highlight bold growthRate={growthRate}
                      tooltip="Media entre el ROC y el Earnings Yield. Greenblatt combinaba estos dos ratios para clasificar empresas: busca compañías buenas (ROC alto, es decir, negocios eficientes) Y baratas (Earnings Yield alto, es decir, precio bajo en relación al beneficio) al mismo tiempo — ni solo baratas, ni solo buenas."
                    />
                  </tbody>
                </table>
              </div>
            </div>
            );
          })()}

          <div style={{ marginTop: 16, display: "flex", gap: 20, flexWrap: "wrap" }}>
            <TTMField label="Beneficio actual (TTM, opcional)" value={selected.ttm_profit} onSave={(v) => updateCompany(selected.id, { ttm_profit: v })} />
            <TTMField label="EBIT actual (TTM, opcional)" value={selected.ttm_ebit} onSave={(v) => updateCompany(selected.id, { ttm_ebit: v })} />
          </div>
          <div style={{ fontSize: 11, color: "var(--muted)", marginTop: 10 }}>
            Si rellenas el Beneficio/EBIT "actual (TTM)", la columna AHORA los usa en vez de los del último año guardado — útil si tienes un dato más reciente que el del último ejercicio cerrado.
          </div>
        </>
      )}

      {showAddCompany && <AddCompanyModal onCancel={() => setShowAddCompany(false)} onSave={addCompany} />}
      {showAddYear && <AddYearModal onCancel={() => setShowAddYear(false)} onSave={addYear} existingYears={years.map((y) => y.year)} />}
    </div>
  );
}

function ShoppingList({ companies, allPrices, onSelect }) {
  const rows = useMemo(() => {
    return companies
      .filter((c) => c.target1 != null || c.target2 != null)
      .map((c) => {
        const price = allPrices[c.id];
        const diff1 = (price != null && c.target1) ? ((c.target1 - price) / price) * 100 : null;
        const diff2 = (price != null && c.target2) ? ((c.target2 - price) / price) * 100 : null;
        // cuánto está el precio POR ENCIMA del objetivo (como % del objetivo) — para los colores
        const above1 = (price != null && c.target1) ? ((price - c.target1) / c.target1) * 100 : null;
        const above2 = (price != null && c.target2) ? ((price - c.target2) / c.target2) * 100 : null;
        const buy1 = price != null && c.target1 != null && price <= c.target1;
        const buy2 = price != null && c.target2 != null && price <= c.target2;
        const almost1 = price != null && c.target1 != null && !buy1 && price <= c.target1 * 1.05;
        const almost2 = price != null && c.target2 != null && !buy2 && price <= c.target2 * 1.05;
        return { company: c, price, diff1, diff2, above1, above2, buy1, buy2, almost1, almost2 };
      })
      .sort((a, b) => {
        const score = (r) => (r.buy2 ? 3 : r.buy1 ? 2 : r.almost2 || r.almost1 ? 1 : 0);
        return score(b) - score(a);
      });
  }, [companies, allPrices]);

  if (rows.length === 0) {
    return <div className="empty">Ninguna empresa tiene Objetivo 1 u Objetivo 2 rellenado todavía — entra en cada una y ponle un precio objetivo.</div>;
  }

  function Flag({ buy, almost, label }) {
    const bg = buy ? "#132A22" : almost ? "#2A2410" : "var(--panel2)";
    const color = buy ? "var(--gain)" : almost ? "var(--gold)" : "var(--muted)";
    return <span className="badge" style={{ background: bg, color }}>{buy ? "SÍ" : almost ? "Casi" : "No"} · {label}</span>;
  }

  // verde: precio a lo sumo un 5% por encima del objetivo (o ya por debajo). amarillo: 5-20% por
  // encima. rojo: más de un 20% por encima.
  function diffColor(above) {
    if (above == null) return "var(--muted)";
    if (above <= 5) return "var(--gain)";
    if (above <= 20) return "var(--gold)";
    return "var(--loss)";
  }

  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Empresa</th><th>Precio actual</th>
            <th>Objetivo 1</th><th>Dif. %</th><th></th>
            <th>Objetivo 2</th><th>Dif. %</th><th></th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.company.id} style={{ cursor: "pointer" }} onClick={() => onSelect(r.company.id)}>
              <td>
                <span style={{ fontWeight: 600 }}>{r.company.ticker}</span>
                <span style={{ color: "var(--muted)", fontSize: 12, marginLeft: 6 }}>{r.company.company_name}</span>
              </td>
              <td className="mono">{r.price != null ? fmtNum(r.price, 2) : "—"}</td>
              <td className="mono" title={r.company.target1_note || undefined}>
                {r.company.target1 != null ? fmtNum(r.company.target1, 2) : "—"}
                {r.company.target1_note && (
                  <div style={{ fontSize: 10, color: "var(--muted)", fontWeight: 400, whiteSpace: "normal", maxWidth: 160 }}>{r.company.target1_note}</div>
                )}
              </td>
              <td className="mono" style={{ color: diffColor(r.above1) }}>{r.diff1 != null ? `${r.diff1 >= 0 ? "+" : ""}${fmtDec(r.diff1, 1)}%` : "—"}</td>
              <td>{r.company.target1 != null && <Flag buy={r.buy1} almost={r.almost1} label="mod." />}</td>
              <td className="mono" title={r.company.target2_note || undefined}>
                {r.company.target2 != null ? fmtNum(r.company.target2, 2) : "—"}
                {r.company.target2_note && (
                  <div style={{ fontSize: 10, color: "var(--muted)", fontWeight: 400, whiteSpace: "normal", maxWidth: 160 }}>{r.company.target2_note}</div>
                )}
              </td>
              <td className="mono" style={{ color: diffColor(r.above2) }}>{r.diff2 != null ? `${r.diff2 >= 0 ? "+" : ""}${fmtDec(r.diff2, 1)}%` : "—"}</td>
              <td>{r.company.target2 != null && <Flag buy={r.buy2} almost={r.almost2} label="fuerte" />}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div style={{ fontSize: 11, color: "var(--muted)", marginTop: 10 }}>
        "Dif. %" es cuánto está el objetivo por encima (+) o por debajo (−) del precio actual. Verde: el precio está como mucho un 5% por encima del objetivo. Amarillo: entre un 5% y un 20% por encima. Rojo: más de un 20% por encima. "SÍ" = el precio ya está en o por debajo del objetivo. "Casi" = está hasta un 5% por encima.
      </div>
    </div>
  );
}

function DalioPanel({ companies, onSelect }) {
  const favored = companies.filter((c) => CURRENT_CYCLE.favored.includes(c.sector));
  const caution = companies.filter((c) => CURRENT_CYCLE.caution.includes(c.sector));
  const neutral = companies.filter((c) => !CURRENT_CYCLE.favored.includes(c.sector) && !CURRENT_CYCLE.caution.includes(c.sector));

  return (
    <div>
      <div className="panel" style={{ marginBottom: 16, background: "var(--panel2)" }}>
        <div style={{ fontWeight: 700, marginBottom: 6 }}>{CURRENT_CYCLE.label}</div>
        <div style={{ fontSize: 13, color: "var(--muted)", marginBottom: 10 }}>{CURRENT_CYCLE.summary}</div>
        <div style={{ fontSize: 12 }}>
          <span style={{ color: "var(--gain)" }}>Favorece: {CURRENT_CYCLE.favored.join(", ")}</span>
          {" · "}
          <span style={{ color: "var(--loss)" }}>Con cautela: {CURRENT_CYCLE.caution.join(", ")}</span>
        </div>
        <div style={{ fontSize: 11, color: "var(--muted)", marginTop: 8 }}>
          Lectura macro (no un ratio objetivo) — actualizada {CURRENT_CYCLE.updated}. Ray Dalio no criba por fundamentales de la empresa, sino por en qué punto del ciclo económico estamos.
        </div>
      </div>

      {companies.some((c) => !c.sector) && (
        <div className="error-banner" style={{ marginBottom: 14, background: "#2A2410", color: "var(--gold)" }}>
          Algunas empresas no tienen sector asignado — entra en cada una y edítalo para que aparezcan clasificadas aquí.
        </div>
      )}

      <CompanyGroup title="Favorecidas por el ciclo actual" companies={favored} color="var(--gain)" onSelect={onSelect} />
      <CompanyGroup title="Neutrales / sin sector claro para este ciclo" companies={neutral} color="var(--muted)" onSelect={onSelect} />
      <CompanyGroup title="Con cautela en este ciclo" companies={caution} color="var(--loss)" onSelect={onSelect} />
    </div>
  );
}

function CompanyGroup({ title, companies, color, onSelect }) {
  if (companies.length === 0) return null;
  return (
    <div style={{ marginBottom: 18 }}>
      <div style={{ fontSize: 13, fontWeight: 600, color, marginBottom: 8 }}>{title} ({companies.length})</div>
      <div className="cards">
        {companies.map((c) => (
          <div key={c.id} className="card" style={{ cursor: "pointer" }} onClick={() => onSelect(c.id)}>
            <div className="card-label">{c.ticker}</div>
            <div className="card-value" style={{ fontSize: 16 }}>{c.company_name || "—"}</div>
            <div className="card-sub">{c.sector || "sin sector"}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

// ---------- Fórmula Mágica (Greenblatt), su variante modificada y la combinada ----------
// Método original de Greenblatt: se ordena la lista por cada métrica por separado, se anota el
// PUESTO (1º, 2º, 3º...) de cada empresa en cada lista, y se suman los puestos. La empresa con
// la SUMA MÁS BAJA es la mejor (está cerca del 1º puesto en todas las métricas a la vez).
// variant "original": ROC + Earnings Yield (2 métricas).
// variant "modified": ROC + Precio/FCF (2 métricas).
// variant "combined": ROC + Earnings Yield + Precio/FCF (3 métricas) — solo puntúa si tiene las 3.
function computeMagicFormulaRanking(companies, allYears, allPrices, variant) {
  const rows = companies.map((c) => {
    const years = (allYears[c.id] || []).slice().sort((a, b) => a.year - b.year);
    const last = years[years.length - 1];
    if (!last) return null;
    const livePrice = allPrices[c.id];
    const shares = last.shares || 0;
    const cap = livePrice != null ? shares * livePrice : null;
    const r = computeYearRatios({ ...last, year_end_price: null, market_cap: cap }, null);

    const earningsYield = r.earningsYield; // mayor = más barata
    const fcf = (last.operating_cash_flow != null && last.capex != null) ? last.operating_cash_flow - last.capex : null;
    const priceFcf = (cap != null && fcf != null && fcf > 0) ? cap / fcf : null; // menor = más barata

    return { company: c, roc: r.roc, earningsYield, priceFcf, livePrice };
  }).filter(Boolean);

  const withRoc = rows.filter((x) => x.roc != null).sort((a, b) => b.roc - a.roc);
  const withEY = rows.filter((x) => x.earningsYield != null).sort((a, b) => b.earningsYield - a.earningsYield);
  const withPFCF = rows.filter((x) => x.priceFcf != null).sort((a, b) => a.priceFcf - b.priceFcf);
  const rocRank = new Map(withRoc.map((x, i) => [x.company.id, i + 1]));
  const eyRank = new Map(withEY.map((x, i) => [x.company.id, i + 1]));
  const pfcfRank = new Map(withPFCF.map((x, i) => [x.company.id, i + 1]));

  return rows
    .map((x) => {
      const puestoRoc = rocRank.get(x.company.id) ?? null;
      const puestoEY = eyRank.get(x.company.id) ?? null;
      const puestoPFCF = pfcfRank.get(x.company.id) ?? null;
      let combinado = null;
      if (variant === "original") {
        combinado = (puestoRoc != null && puestoEY != null) ? puestoRoc + puestoEY : null;
      } else if (variant === "modified") {
        combinado = (puestoRoc != null && puestoPFCF != null) ? puestoRoc + puestoPFCF : null;
      } else if (variant === "combined") {
        combinado = (puestoRoc != null && puestoEY != null && puestoPFCF != null) ? puestoRoc + puestoEY + puestoPFCF : null;
      }
      return { ...x, puestoRoc, puestoEY, puestoPFCF, combinado };
    })
    .sort((a, b) => {
      if (a.combinado == null && b.combinado == null) return 0;
      if (a.combinado == null) return 1;
      if (b.combinado == null) return -1;
      return a.combinado - b.combinado;
    });
}

function MagicFormulaPanel({ companies, allYears, allPrices, variant, onSelect }) {
  const rows = useMemo(() => computeMagicFormulaRanking(companies, allYears, allPrices, variant), [companies, allYears, allPrices, variant]);

  if (variant === "combined") {
    return (
      <div>
        <div style={{ fontSize: 12, color: "var(--muted)", marginBottom: 12, lineHeight: 1.5 }}>
          Combina las 3 métricas: cada empresa recibe un puesto por ROC, otro por Earnings Yield y otro por Precio/FCF; se suman los 3 puestos y se ordena de menor a mayor suma — la puntuación más baja es la mejor (cerca del 1º puesto en las 3 cosas a la vez). Solo puntúan las empresas que tengan las 3 métricas disponibles (necesita EBIT y Flujo de caja operativo + CapEx del último año).
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>#</th><th>Empresa</th>
                <th>ROC</th><th>Puesto ROC</th>
                <th>Earnings Yield</th><th>Puesto EY</th>
                <th>Precio/FCF</th><th>Puesto P/FCF</th>
                <th>Puntuación (menor = mejor)</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={r.company.id} style={{ cursor: "pointer" }} onClick={() => onSelect(r.company.id)}>
                  <td className="mono" style={{ color: "var(--muted)" }}>{i + 1}</td>
                  <td>
                    <span style={{ fontWeight: 600 }}>{r.company.ticker}</span>
                    <span style={{ color: "var(--muted)", fontSize: 12, marginLeft: 6 }}>{r.company.company_name}</span>
                  </td>
                  <td className="mono">{r.roc != null ? fmtPct(r.roc, 1) : "—"}</td>
                  <td className="mono" style={{ color: "var(--muted)" }}>{r.puestoRoc ?? "—"}</td>
                  <td className="mono">{r.earningsYield != null ? fmtPct(r.earningsYield, 1) : "—"}</td>
                  <td className="mono" style={{ color: "var(--muted)" }}>{r.puestoEY ?? "—"}</td>
                  <td className="mono">{r.priceFcf != null ? fmtNum(r.priceFcf, 2) + "x" : "—"}</td>
                  <td className="mono" style={{ color: "var(--muted)" }}>{r.puestoPFCF ?? "—"}</td>
                  <td className="mono" style={{ fontWeight: 700, color: r.combinado != null ? "var(--gold)" : "var(--muted)" }}>{r.combinado ?? "faltan datos"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    );
  }

  const labelB = variant === "modified" ? "Precio / FCF" : "Earnings Yield";
  const metricBKey = variant === "modified" ? "priceFcf" : "earningsYield";
  const puestoBKey = variant === "modified" ? "puestoPFCF" : "puestoEY";

  return (
    <div>
      <div style={{ fontSize: 12, color: "var(--muted)", marginBottom: 12, lineHeight: 1.5 }}>
        Método original de Greenblatt: cada empresa recibe un puesto por ROC y otro por {labelB.toLowerCase()}; se suman los dos puestos y se ordena de menor a mayor suma — la puntuación más baja es la mejor (cerca del 1º puesto en ambas cosas a la vez).
        {variant === "modified" && " Aquí, en vez de Earnings Yield, se usa Precio/FCF (más bajo = más barata) — necesita Flujo de caja operativo y CapEx guardados en el último año."}
      </div>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>#</th><th>Empresa</th><th>ROC</th><th>Puesto ROC</th><th>{labelB}</th><th>Puesto {labelB}</th><th>Puntuación (menor = mejor)</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={r.company.id} style={{ cursor: "pointer" }} onClick={() => onSelect(r.company.id)}>
                <td className="mono" style={{ color: "var(--muted)" }}>{i + 1}</td>
                <td>
                  <span style={{ fontWeight: 600 }}>{r.company.ticker}</span>
                  <span style={{ color: "var(--muted)", fontSize: 12, marginLeft: 6 }}>{r.company.company_name}</span>
                </td>
                <td className="mono">{r.roc != null ? fmtPct(r.roc, 1) : "—"}</td>
                <td className="mono" style={{ color: "var(--muted)" }}>{r.puestoRoc ?? "—"}</td>
                <td className="mono">{r[metricBKey] != null ? (variant === "modified" ? fmtNum(r[metricBKey], 2) + "x" : fmtPct(r[metricBKey], 1)) : "—"}</td>
                <td className="mono" style={{ color: "var(--muted)" }}>{r[puestoBKey] ?? "—"}</td>
                <td className="mono" style={{ fontWeight: 700, color: r.combinado != null ? "var(--gold)" : "var(--muted)" }}>{r.combinado ?? "faltan datos"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function ScreeningList({ companies, allYears, allPrices, investorFilter, onSelect }) {
  const results = useMemo(() => {
    return companies.map((c) => {
      const years = (allYears[c.id] || []).slice().sort((a, b) => a.year - b.year);
      const livePrice = allPrices[c.id];
      const lastYear = years[years.length - 1];
      let nowRatios = null;
      if (lastYear) {
        const shares = lastYear.shares || 0;
        const cap = livePrice != null ? shares * livePrice : null;
        nowRatios = computeYearRatios({ ...lastYear, year_end_price: null, market_cap: cap });
      }
      const checks = evaluateInvestor(investorFilter, years, nowRatios, livePrice);
      const passed = checks.filter((ch) => ch.pass).length;
      return { company: c, checks, passed, total: checks.length, nowRatios };
    }).sort((a, b) => (b.total ? b.passed / b.total : 0) - (a.total ? a.passed / a.total : 0));
  }, [companies, allYears, allPrices, investorFilter]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      {results.map((r) => (
        <div key={r.company.id} className="panel" style={{ padding: "12px 16px", cursor: "pointer" }} onClick={() => onSelect(r.company.id)}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: r.checks.length ? 8 : 0 }}>
            <div>
              <span style={{ fontWeight: 600 }}>{r.company.ticker}</span>
              <span style={{ color: "var(--muted)", fontSize: 13, marginLeft: 8 }}>{r.company.company_name}</span>
            </div>
            <span
              className="badge"
              style={{
                background: r.total === 0 ? "var(--panel2)" : r.passed === r.total ? "#132A22" : r.passed === 0 ? "#3A1A1A" : "#2A2410",
                color: r.total === 0 ? "var(--muted)" : r.passed === r.total ? "var(--gain)" : r.passed === 0 ? "var(--loss)" : "var(--gold)",
              }}
            >
              {r.total === 0 ? "Sin años guardados" : `Cumple ${r.passed}/${r.total}`}
            </span>
          </div>
          {r.checks.length > 0 && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
              {r.checks.map((ch, i) => (
                <span key={i} style={{ fontSize: 11, padding: "3px 8px", borderRadius: 4, background: ch.pass ? "#132A22" : "#3A1A1A", color: ch.pass ? "var(--gain)" : "var(--loss)" }}>
                  {ch.pass ? "✓" : "✗"} {ch.label} ({ch.detail})
                </span>
              ))}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

// trend: "up" = subir respecto al año anterior es mejora (verde); "down" = bajar es mejora (verde)
function trendColor(curr, prev, trend) {
  if (!trend || curr == null || prev == null || prev === curr) return undefined;
  const improved = trend === "up" ? curr > prev : curr < prev;
  return improved ? "var(--gain)" : "var(--loss)";
}
// thresholds: {good: n, bad: n} — por encima de "good" = verde, por debajo de "bad" = rojo
function thresholdColor(v, thresholds) {
  if (!thresholds || v == null) return undefined;
  if (v >= thresholds.good) return "var(--gain)";
  if (v < thresholds.bad) return "var(--loss)";
  return undefined;
}
const SOFT_GRAY = "#9AA5B8";

function RawRow({ label, years, field, onDelete, decimals = 0, trend, muted }) {
  return (
    <tr>
      <td style={{ color: "var(--muted)" }}>{label}</td>
      {years.map((y, i) => {
        const v = y[field];
        const prev = i > 0 ? years[i - 1][field] : null;
        const color = muted ? SOFT_GRAY : trendColor(v, prev, trend);
        return (
          <td key={y.id} className="mono" style={{ color }}>
            {v != null ? fmtNum(v, decimals) : "—"}
          </td>
        );
      })}
    </tr>
  );
}

function ComputedRow({ label, years, calcKey, nowData, isPct, decimals = 2, highlight, bold, trend, thresholds, tooltip, growthRate }) {
  return (
    <tr>
      <td
        style={{ color: highlight ? "var(--gold)" : "var(--muted)", fontWeight: bold ? 700 : 400, cursor: tooltip ? "help" : undefined, textDecoration: tooltip ? "underline dotted" : undefined }}
        title={tooltip}
      >
        {label}
      </td>
      {years.map((y, i) => {
        const v = computeYearRatios(y, growthRate)[calcKey];
        const prev = i > 0 ? computeYearRatios(years[i - 1], growthRate)[calcKey] : null;
        const color = thresholds ? thresholdColor(v, thresholds) : trendColor(v, prev, trend);
        return (
          <td key={y.id} className="mono" style={{ fontWeight: bold ? 700 : 400, color }}>
            {isPct ? fmtPct(v, decimals) : fmtNum(v, decimals)}
          </td>
        );
      })}
    </tr>
  );
}

function CompanyDescription({ value, onSave }) {
  const [editing, setEditing] = useState(false);
  const [val, setVal] = useState(value ?? "");
  useEffect(() => { setVal(value ?? ""); }, [value]);

  function commit() {
    onSave(val.trim() === "" ? null : val.trim());
    setEditing(false);
  }

  if (editing) {
    return (
      <div style={{ marginBottom: 14 }}>
        <textarea
          value={val}
          onChange={(e) => setVal(e.target.value)}
          onBlur={commit}
          placeholder="¿A qué se dedica esta empresa?"
          rows={3}
          autoFocus
          style={{ width: "100%", resize: "vertical", fontSize: 13, fontFamily: "inherit" }}
        />
      </div>
    );
  }
  return (
    <div
      style={{ marginBottom: 14, fontSize: 13, color: value ? "var(--text)" : "var(--muted)", fontStyle: value ? "normal" : "italic", cursor: "pointer", lineHeight: 1.5 }}
      onClick={() => setEditing(true)}
      title="Clic para editar"
    >
      {value || "+ añadir un resumen de a qué se dedica la empresa"}
    </div>
  );
}

function TargetCard({ label, value, currency, onSave, editable = true, note, onSaveNote }) {
  const [editing, setEditing] = useState(false);
  const [val, setVal] = useState(value ?? "");
  useEffect(() => { setVal(value ?? ""); }, [value]);

  const [editingNote, setEditingNote] = useState(false);
  const [noteVal, setNoteVal] = useState(note ?? "");
  useEffect(() => { setNoteVal(note ?? ""); }, [note]);

  function commitValue() {
    onSave(val === "" ? null : Number(val));
    setEditing(false);
  }

  return (
    <div className="card">
      <div className="card-label">{label}</div>
      {editable && editing ? (
        <div style={{ display: "flex", gap: 6, marginTop: 4 }}>
          <input
            type="number" className="price-input" style={{ width: "100%" }} value={val}
            onChange={(e) => setVal(e.target.value)}
            onBlur={commitValue}
            onKeyDown={(e) => { if (e.key === "Enter") commitValue(); if (e.key === "Escape") { setVal(value ?? ""); setEditing(false); } }}
            autoFocus
          />
          <button className="icon-btn" style={{ color: "var(--gain)" }} onMouseDown={(e) => e.preventDefault()} onClick={commitValue}>✓</button>
        </div>
      ) : (
        <div className="card-value" style={{ cursor: editable ? "pointer" : "default" }} onClick={() => editable && setEditing(true)}>
          {value != null ? fmtNum(value, 2) : "—"}
        </div>
      )}
      <div className="card-sub">{currency}{editable && !editing ? " · clic para editar" : ""}</div>

      {onSaveNote && (
        editingNote ? (
          <div style={{ marginTop: 8, display: "flex", flexDirection: "column", gap: 6 }}>
            <textarea
              value={noteVal}
              onChange={(e) => setNoteVal(e.target.value)}
              onBlur={() => { onSaveNote(noteVal === "" ? null : noteVal); setEditingNote(false); }}
              placeholder="¿Por qué este precio?"
              rows={2}
              style={{ width: "100%", resize: "vertical", fontSize: 12, fontFamily: "inherit" }}
              autoFocus
            />
            <button
              className="btn btn-ghost"
              style={{ padding: "4px 10px", fontSize: 11, alignSelf: "flex-start" }}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => { onSaveNote(noteVal === "" ? null : noteVal); setEditingNote(false); }}
            >
              Guardar nota
            </button>
          </div>
        ) : (
          <div
            style={{ marginTop: 8, fontSize: 11, color: note ? "var(--text)" : "var(--muted)", cursor: "pointer", fontStyle: note ? "normal" : "italic" }}
            onClick={() => setEditingNote(true)}
          >
            {note || "+ añadir observación"}
          </div>
        )
      )}
    </div>
  );
}

function TTMField({ label, value, onSave }) {
  const [val, setVal] = useState(value ?? "");
  useEffect(() => { setVal(value ?? ""); }, [value]);
  return (
    <div className="field" style={{ minWidth: 220 }}>
      <div className="field-label">{label}</div>
      <div style={{ display: "flex", gap: 6 }}>
        <input type="number" value={val} onChange={(e) => setVal(e.target.value)} />
        <button className="btn btn-ghost" style={{ padding: "6px 10px", fontSize: 12 }} onClick={() => onSave(val === "" ? null : Number(val))}>Guardar</button>
      </div>
    </div>
  );
}

const SECTORS = [
  "Energía", "Materiales", "Industriales", "Financieras", "Consumo discrecional", "Consumo básico",
  "Salud", "Tecnología", "Comunicación", "Utilities", "Inmobiliario",
];

function AddCompanyModal({ onCancel, onSave }) {
  const [ticker, setTicker] = useState("");
  const [name, setName] = useState("");
  const [currency, setCurrency] = useState("USD");
  const [sector, setSector] = useState("");

  function submit() {
    if (!ticker) return;
    onSave({ ticker, company_name: name, currency, sector });
  }

  return (
    <div className="modal-overlay">
      <div className="modal">
        <div className="modal-head"><div className="modal-title">Nueva empresa</div><button className="close-btn" onClick={onCancel}><X size={18} /></button></div>
        <div className="form-grid">
          <div className="field"><div className="field-label">Ticker</div><input value={ticker} onChange={(e) => setTicker(e.target.value)} placeholder="HAL" /></div>
          <div className="field"><div className="field-label">Divisa</div>
            <select value={currency} onChange={(e) => setCurrency(e.target.value)}>
              <option value="USD">USD ($)</option><option value="EUR">EUR (€)</option><option value="GBP">GBP (£)</option>
            </select>
          </div>
          <div className="field"><div className="field-label">Sector (opcional, para el filtro de Ray Dalio)</div>
            <select value={sector} onChange={(e) => setSector(e.target.value)}>
              <option value="">— Sin especificar —</option>
              {SECTORS.map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
          </div>
          <div className="field"><div className="field-label">Nombre (opcional)</div><input value={name} onChange={(e) => setName(e.target.value)} placeholder="Halliburton" /></div>
        </div>
        <button className="btn btn-gold" style={{ width: "100%", marginTop: 18, justifyContent: "center" }} onClick={submit}>Guardar empresa</button>
      </div>
    </div>
  );
}

function AddYearModal({ onCancel, onSave, existingYears }) {
  const [year, setYear] = useState(new Date().getFullYear());
  const [fields, setFields] = useState({
    shares: "", current_assets: "", non_current_assets: "", current_liabilities: "", non_current_liabilities: "",
    intangibles: "", profit: "", dividend_per_share: "", ebit: "", year_end_price: "",
    revenue: "", gross_profit: "", ebitda: "", total_debt: "", cash: "", operating_cash_flow: "", capex: "",
  });

  function upd(k, v) { setFields((prev) => ({ ...prev, [k]: v })); }

  function submit() {
    if (existingYears.includes(Number(year))) return;
    const row = { year: Number(year) };
    for (const k in fields) row[k] = fields[k] === "" ? null : Number(fields[k]);
    onSave(row);
  }

  const labels = {
    shares: "Nº acciones", current_assets: "Activo corriente", non_current_assets: "Activo no corriente",
    current_liabilities: "Pasivo corriente", non_current_liabilities: "Pasivo no corriente", intangibles: "Intangibles",
    profit: "Beneficio", dividend_per_share: "Dividendo/acción", ebit: "EBIT", year_end_price: "Cotización cierre de año",
  };
  const labelsTrampa = {
    revenue: "Ingresos totales", gross_profit: "Beneficio bruto", ebitda: "EBITDA",
    total_debt: "Deuda total (Total Debt)", cash: "Efectivo y equivalentes",
    operating_cash_flow: "Flujo de caja operativo", capex: "CapEx (inversión en activo fijo)",
  };

  return (
    <div className="modal-overlay">
      <div className="modal">
        <div className="modal-head"><div className="modal-title">Añadir año</div><button className="close-btn" onClick={onCancel}><X size={18} /></button></div>
        <div className="form-grid">
          <div className="field"><div className="field-label">Año</div><input type="number" value={year} onChange={(e) => setYear(e.target.value)} /></div>
          {Object.keys(labels).map((k) => (
            <div className="field" key={k}>
              <div className="field-label">{labels[k]}</div>
              <input type="number" value={fields[k]} onChange={(e) => upd(k, e.target.value)} />
            </div>
          ))}
        </div>
        <div className="field-label" style={{ marginTop: 18, marginBottom: 8, color: "var(--gold)" }}>Para detectar trampas de valor (opcional)</div>
        <div className="form-grid">
          {Object.keys(labelsTrampa).map((k) => (
            <div className="field" key={k}>
              <div className="field-label">{labelsTrampa[k]}</div>
              <input type="number" value={fields[k]} onChange={(e) => upd(k, e.target.value)} />
            </div>
          ))}
        </div>
        <button className="btn btn-gold" style={{ width: "100%", marginTop: 18, justifyContent: "center" }} onClick={submit}>Guardar año</button>
      </div>
    </div>
  );
}
