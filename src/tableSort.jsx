// Orden de tablas por encabezado (compartido). Pulsar un encabezado ordena por esa columna; pulsar otra vez invierte.
export function sortRows(rows, sort, getters) {
  if (!sort || !sort.key) return rows;
  const get = getters && getters[sort.key] ? getters[sort.key] : (r) => r[sort.key];
  const dir = sort.dir === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => {
    const va = get(a), vb = get(b);
    const na = va == null || Number.isNaN(va), nb = vb == null || Number.isNaN(vb);
    if (na && nb) return 0;
    if (na) return 1; // los vacíos siempre al final
    if (nb) return -1;
    if (typeof va === "string" || typeof vb === "string") return String(va).localeCompare(String(vb), "es", { sensitivity: "base" }) * dir;
    return (va - vb) * dir;
  });
}

// text = true: la primera pulsación ordena A→Z; si no, de mayor a menor.
export function SortTh({ label, k, sort, setSort, text = false, style }) {
  const active = sort && sort.key === k;
  return (
    <th
      onClick={() => setSort((cur) => (cur && cur.key === k ? { key: k, dir: cur.dir === "asc" ? "desc" : "asc" } : { key: k, dir: text ? "asc" : "desc" }))}
      style={{ ...style, cursor: "pointer", userSelect: "none", whiteSpace: "nowrap" }}
      title="Pulsa para ordenar por esta columna"
    >
      {label}{active ? (sort.dir === "asc" ? " ▲" : " ▼") : ""}
    </th>
  );
}
