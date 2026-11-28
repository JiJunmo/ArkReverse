import { syntaxTokens } from "./syntax-highlighter.js";

export function lineOffsets(text) {
  const values = [0];
  for (let i = 0; i < text.length; i++)
    if (text.charCodeAt(i) === 10) values.push(i + 1);
  return values;
}
export function lineAt(starts, offset) {
  let lo = 0,
    hi = starts.length;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid;
  }
  return lo;
}

export function selectionAnchorOffset(text, start, end = start) {
  const safeStart = Math.max(0, Math.min(text.length, start ?? 0));
  const safeEnd = Math.max(safeStart, Math.min(text.length, end ?? safeStart));
  if (safeStart >= safeEnd) return safeStart;
  let offset = safeStart;
  while (offset < safeEnd && /\s/.test(text[offset])) offset++;
  return offset < safeEnd ? offset : safeStart;
}

/** Native read-only text selection with a bounded, visible-lines-only presentation. No online language service. */
export function createSourceEditor(root, onPointer) {
  const paint = document.getElementById("code-content"),
    gutter = document.getElementById("line-numbers");
  const input = document.createElement("textarea");
  input.className = "source-editor-input";
  input.readOnly = true;
  input.wrap = "off";
  input.spellcheck = false;
  input.inputMode = "none";
  input.setAttribute("inputmode", "none");
  input.setAttribute("aria-label", "只读反编译代码");
  input.setAttribute("autocomplete", "off");
  paint.setAttribute("aria-hidden", "true");
  root.classList.add("source-editor");
  root.append(input);
  let text = "",
    starts = [0],
    language = "plaintext",
    marks = [],
    animation = null;
  const render = () => {
    animation = null;
    const lineHeight = parseFloat(getComputedStyle(input).lineHeight) || 21;
    const first = Math.max(0, Math.floor(input.scrollTop / lineHeight) - 4),
      last = Math.min(
        starts.length,
        first + Math.ceil(input.clientHeight / lineHeight) + 9,
      );
    const start = starts[first],
      end = starts[last] ?? text.length,
      slice = text.slice(start, end);
    paint.replaceChildren();
    gutter.textContent = Array.from({ length: last - first }, (_, i) =>
      String(first + i + 1),
    ).join("\n");
    const top = 14 + first * lineHeight - input.scrollTop;
    paint.style.transform = `translate(${-input.scrollLeft}px, ${top}px)`;
    gutter.style.transform = `translateY(${top}px)`;
    const tokens = syntaxTokens(slice, language);
    const local = marks
      .filter((mark) => mark.start < end && mark.end > start)
      .map((mark) => ({
        ...mark,
        start: Math.max(0, mark.start - start),
        end: Math.min(slice.length, mark.end - start),
      }));
    const points = [
      ...new Set([
        0,
        slice.length,
        ...tokens.flatMap((t) => [t.start, t.end]),
        ...local.flatMap((t) => [t.start, t.end]),
      ]),
    ].sort((a, b) => a - b);
    let tokenIndex = 0;
    for (let i = 0; i < points.length - 1; i++) {
      const a = points[i],
        b = points[i + 1];
      if (a === b) continue;
      while (tokens[tokenIndex]?.end <= a) tokenIndex++;
      const token = tokens[tokenIndex];
      const classes = [];
      if (token && token.start <= a && token.end >= b)
        classes.push(token.className);
      for (const mark of local)
        if (mark.start <= a && mark.end >= b)
          classes.push(
            mark.className ??
              (mark.active ? "mapping-active" : "mapping-related"),
          );
      if (!classes.length)
        paint.append(document.createTextNode(slice.slice(a, b)));
      else {
        const span = document.createElement("span");
        span.className = classes.join(" ");
        span.textContent = slice.slice(a, b);
        paint.append(span);
      }
    }
  };
  const schedule = () => {
    if (animation === null) animation = requestAnimationFrame(render);
  };
  input.addEventListener("scroll", schedule);
  new ResizeObserver(schedule).observe(root);
  const setCommandHover = (active) => {
    root.classList.toggle("command-hover", Boolean(active));
  };
  window.addEventListener("keydown", (event) => {
    if (event.metaKey || event.ctrlKey) setCommandHover(true);
  });
  window.addEventListener("keyup", (event) => {
    if (!event.metaKey && !event.ctrlKey) setCommandHover(false);
  });
  window.addEventListener("blur", () => setCommandHover(false));
  input.addEventListener("mouseup", (event) => {
    if (event.button !== 0) return;
    onPointer({
      offset: selectionAnchorOffset(text, input.selectionStart, input.selectionEnd),
      command: event.metaKey || event.ctrlKey,
      event,
    });
  });
  input.addEventListener("dblclick", (event) => {
    if (!event.metaKey && !event.ctrlKey)
      onPointer({
        offset: selectionAnchorOffset(text, input.selectionStart, input.selectionEnd),
        command: true,
        event,
      });
  });
  input.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    onPointer({
      offset: selectionAnchorOffset(text, input.selectionStart, input.selectionEnd),
      context: true,
      event,
    });
  });
  return {
    input,
    set(content, kind, ranges = []) {
      const changed = text !== content;
      text = content;
      language = kind;
      marks = ranges;
      if (changed) {
        input.value = text;
        starts = lineOffsets(text);
        input.scrollTop = 0;
        input.scrollLeft = 0;
      }
      render();
    },
    selection() {
      return {
        start: input.selectionStart,
        end: input.selectionEnd,
        anchor: selectionAnchorOffset(text, input.selectionStart, input.selectionEnd),
        scrollTop: input.scrollTop,
        scrollLeft: input.scrollLeft,
      };
    },
    restore(position) {
      input.setSelectionRange(
        position.start ?? 0,
        position.end ?? position.start ?? 0,
      );
      input.scrollTop = position.scrollTop ?? 0;
      input.scrollLeft = position.scrollLeft ?? 0;
      render();
    },
    reveal(start, end = start) {
      input.focus();
      input.setSelectionRange(start, end);
      const lh = parseFloat(getComputedStyle(input).lineHeight) || 21;
      input.scrollTop = Math.max(
        0,
        lineAt(starts, start) * lh - input.clientHeight / 3,
      );
      render();
    },
    find(query, backwards = false) {
      if (!query) return false;
      const from = backwards
        ? Math.max(0, input.selectionStart - 1)
        : input.selectionEnd;
      let index = backwards
        ? text.lastIndexOf(query, from)
        : text.indexOf(query, from);
      if (index < 0)
        index = backwards ? text.lastIndexOf(query) : text.indexOf(query);
      if (index < 0) return false;
      this.reveal(index, index + query.length);
      return true;
    },
    goLine(line) {
      const offset = starts[Math.min(starts.length - 1, Math.max(0, line - 1))];
      this.reveal(offset);
    },
  };
}
