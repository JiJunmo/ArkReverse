export function node(tag, className = "", text) {
  const value = document.createElement(tag);
  value.className = className;
  if (text !== undefined) value.textContent = String(text);
  return value;
}

export function note(text, className = "muted") { return node("p", className, text); }

export function button(text, action) {
  const value = node("button", "small-button", text);
  value.type = "button";
  value.addEventListener("click", () => { void action(); });
  return value;
}

export function section(title) {
  const value = node("section", "package-card");
  value.append(node("h2", "", title));
  return value;
}

export function metadata(values) {
  const list = node("dl", "package-metadata");
  for (const [key, value] of Object.entries(values)) {
    const content = node("dd");
    if (value instanceof Node) content.append(value);
    else content.textContent = value == null ? "—" : typeof value === "object" ? JSON.stringify(value) : String(value);
    list.append(node("dt", "", key), content);
  }
  return list;
}

export function table(headers) {
  const wrapper = node("div", "package-table-scroll");
  const grid = node("table", "package-table"), head = node("thead"), header = node("tr"), rows = node("tbody");
  for (const label of headers) {
    const cell = node("th", "", label);
    cell.scope = "col";
    header.append(cell);
  }
  head.append(header); grid.append(head, rows); wrapper.append(grid);
  return { wrapper, rows };
}

export function cell(value) {
  const result = node("td");
  if (value instanceof Node) result.append(value);
  else result.textContent = value == null ? "—" : String(value);
  return result;
}
