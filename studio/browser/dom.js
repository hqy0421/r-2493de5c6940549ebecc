export function node(tag, value, css) {
  const el = document.createElement(tag);
  if (value !== undefined) el.textContent = value;
  if (css) el.className = css;
  return el;
}

export function control(label, action, type = "button") {
  const button = node("button", label);
  button.type = type;
  if (action) button.addEventListener("click", action);
  return button;
}

export function textField(label, field) {
  const holder = node("label", label);
  holder.append(field);
  return holder;
}

export function properties(values) {
  const listing = node("dl", undefined, "properties");
  for (const [label, text] of values) {
    listing.append(node("dt", label), node("dd", text));
  }
  return listing;
}

export function makeOptionList(field, entries, selected) {
  field.replaceChildren(...entries.map(([id, label]) => new Option(label, id)));
  if (selected !== undefined && entries.some(([id]) => id === selected)) {
    field.value = selected;
  }
}

export function readableTime(value) {
  return new Date(value).toLocaleString("zh-CN", {dateStyle: "medium", timeStyle: "short"});
}

export function tableBox(headers, rows, name, empty, rowHeaders = false) {
  if (rows.length === 0 && empty) return node("p", empty, "empty");
  const wrapper = node("div", undefined, "scroll");
  wrapper.tabIndex = 0;
  wrapper.setAttribute("aria-label", name);
  const table = node("table");
  table.setAttribute("aria-label", name);
  const header = table.createTHead().insertRow();
  for (const title of headers) {
    const th = node("th", title);
    th.scope = "col";
    header.append(th);
  }
  const body = table.createTBody();
  for (const row of rows) {
    const tr = body.insertRow();
    row.forEach((value, i) => {
      const isHeader = rowHeaders && i === 0;
      const cell = node(isHeader ? "th" : "td");
      if (isHeader) cell.scope = "row";
      if (value instanceof Node) cell.append(value);
      else cell.textContent = value ?? "—";
      tr.append(cell);
    });
  }
  wrapper.append(table);
  return wrapper;
}

export function boardBox(grid, selected, choose, options = {}) {
  const {faultIds = [], onToggleFault = null} = options;
  const faultSet = new Set(faultIds);
  const columns = grid[0].map((_, i) => "列 " + (i + 1));
  const rows = grid.map((row, i) => [
    "行 " + (i + 1),
    ...row.map(item => {
      if (!item) return node("span", "—", "blank");
      const faulted = faultSet.has(item.id);
      if (!choose) {
        const view = node("span", undefined, "board-cell-view" + (faulted ? " is-fault" : ""));
        view.append(node("span", item.label, "board-label"));
        if (faulted) view.append(node("span", "坏触点", "fault-badge"));
        return view;
      }
      const slot = node("div", undefined, "cell-slot" + (faulted ? " is-fault" : ""));
      const focus = control(item.label, () => choose(item.id));
      focus.dataset.cell = item.id;
      focus.setAttribute("aria-pressed", String(item.id === selected));
      focus.setAttribute("aria-label", item.label + "，第 " + item.row + " 行第 " + item.col + " 列"
        + (faulted ? "，已标记坏触点，扫描跳过" : ""));
      slot.append(focus);
      if (onToggleFault) {
        const toggle = control(faulted ? "恢复" : "坏", () => onToggleFault(item.id));
        toggle.type = "button";
        toggle.className = "fault-toggle" + (faulted ? " is-fault" : "");
        toggle.dataset.faultToggle = item.id;
        toggle.setAttribute("aria-pressed", String(faulted));
        toggle.setAttribute("aria-label",
          (faulted ? "恢复" : "标记") + item.label + "（第 " + item.row + " 行第 " + item.col + " 列）的坏触点");
        toggle.title = faulted ? "恢复该触点，扫描重新经过此格" : "标记为坏触点，扫描不再停在这一格";
        slot.append(toggle);
      } else if (faulted) {
        slot.append(node("span", "坏触点", "fault-badge"));
      }
      return slot;
    }),
  ]);
  const box = tableBox(["", ...columns], rows, "实际板面", null, true);
  box.querySelector("table").classList.add("board");
  return box;
}

export function download(body, type, name) {
  const blob = new Blob([body], {type});
  const url = URL.createObjectURL(blob);
  const link = node("a");
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

