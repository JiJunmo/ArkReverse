import { button, cell, metadata, node, note, section, table } from "./package-elements.js";

const declared = value => value === true ? "是" : value === false ? "否" : value == null ? "未声明" : "格式未知";
const list = value => Array.isArray(value) ? value : [];
const textList = value => list(value).filter(item => typeof item === "string").join("、");

export function renderModuleManifest(module, raw, { showJson, openSource, resolveResource }) {
  const view = node("div", "module-manifest");
  const overview = section("模块概览");
  const config = raw.module;
  const main = module.components.filter(component => component.main);
  const mainLink = main.length === 1 ? button(module.mainElement, () => reveal(main[0])) : module.mainElement;
  overview.append(metadata({ 包名: module.app.bundleName, 版本: [module.app.versionName, module.app.versionCode]
    .filter(value => typeof value === "string" || typeof value === "number").join(" / ") || null,
  模块名: module.name, 模块类型: module.type, 主组件: mainLink,
  模块入口脚本: sourceEntry(module.srcEntry, module.source, openSource) }));
  view.append(overview);

  const components = section("组件");
  const filter = node("input", "module-filter");
  filter.type = "search"; filter.placeholder = "筛选组件名称"; filter.setAttribute("aria-label", "筛选组件名称");
  const { wrapper, rows } = table(["名称", "类型", "导出声明", "权限要求", "源码入口"]);
  const empty = note("此模块没有声明组件");
  const entries = module.components.map(component => {
    const value = component.evidence.value;
    const name = button(component.name, () => toggle(component));
    name.setAttribute("aria-expanded", "false");
    const title = cell(name);
    if (component.main) title.append(node("span", "module-main-label", "主组件"));
    const row = node("tr");
    row.append(title, cell(component.type === "ability" ? "Ability" : component.type),
      cell(declared(component.exported)), cell(textList(value?.permissions) || (value?.permissions == null ? "未声明" : "—")),
      cell(sourceEntry(component.srcEntry, component.source, openSource)));
    return { component, name, row };
  });
  let expanded = null, detail = null;
  function toggle(component) {
    const entry = entries.find(item => item.component === component);
    if (expanded === entry) {
      entry.name.setAttribute("aria-expanded", "false");
      detail.remove(); expanded = null; detail = null;
      return;
    }
    expanded?.name.setAttribute("aria-expanded", "false");
    detail?.remove();
    expanded = entry;
    entry.name.setAttribute("aria-expanded", "true");
    const pointer = component.evidence.jsonPointer, value = component.evidence.value ?? {};
    const panel = node("div", "module-detail");
    panel.append(metadata({ 源码路径: component.srcEntry, 入口关联: component.source.reason,
      标签: resource(value.label, pointer + "/label"), 图标: resource(value.icon, pointer + "/icon"),
      描述: resource(value.description, pointer + "/description") }));
    const actions = node("div", "module-actions");
    actions.append(button("组件 JSON", () => showJson(pointer)));
    if (Object.hasOwn(value, "exported")) actions.append(button("导出声明 JSON", () => showJson(pointer + "/exported")));
    if (Object.hasOwn(value, "permissions")) actions.append(button("权限要求 JSON", () => showJson(pointer + "/permissions")));
    panel.append(actions);
    for (const skill of list(component.skills)) {
      const rule = node("div", "module-skill");
      rule.append(metadata({ 动作: textList(skill?.actions) || null, 实体: textList(skill?.entities) || null }));
      for (const uri of list(skill?.uris)) if (uri && typeof uri === "object") rule.append(metadata(uri));
      panel.append(rule);
    }
    const content = cell(panel);
    content.colSpan = 5;
    detail = node("tr", "module-detail-row"); detail.append(content); entry.row.after(detail);
  }
  function updateFilter() {
    const search = filter.value.trim().toLowerCase();
    const shown = entries.filter(({ component }) => component.name.toLowerCase().includes(search));
    rows.replaceChildren(...shown.map(item => item.row));
    if (expanded && shown.includes(expanded)) expanded.row.after(detail);
    wrapper.hidden = shown.length === 0;
    empty.hidden = shown.length !== 0;
    if (entries.length) empty.textContent = "没有匹配的组件";
  }
  function reveal(component) {
    filter.value = ""; updateFilter();
    if (expanded?.component !== component) toggle(component);
    expanded.name.focus({ preventScroll: true });
    expanded.row.scrollIntoView({ block: "nearest" });
  }
  filter.addEventListener("input", updateFilter);
  if (entries.length) components.append(filter);
  components.append(wrapper, empty); updateFilter(); view.append(components);

  const permissions = section("权限");
  const requestKey = config.requestPermissions != null ? "requestPermissions" : "reqPermissions";
  addPermissions("申请的权限", module.permissions, requestKey, true);
  addPermissions("定义的权限", module.definedPermissions, "definePermissions", false);
  view.append(permissions);

  const resources = section("页面与资源");
  const fields = { 页面清单: resource(module.pages, config.pages != null ? "/module/pages" : "/module/js"),
    应用标签: resource(module.app.label, "/app/label"), 应用图标: resource(module.app.icon, "/app/icon"),
    模块描述: resource(config.description, "/module/description"), 依赖: config.dependencies };
  if (Object.values(fields).some(value => value != null)) {
    resources.append(metadata(Object.fromEntries(Object.entries(fields).filter(([, value]) => value != null))));
    view.append(resources);
  }
  return view;

  function addPermissions(title, value, key, requested) {
    const pointer = "/module/" + key;
    permissions.append(node("h3", "", title));
    if (!Array.isArray(value) || !value.length) {
      permissions.append(Array.isArray(value) ? note("未声明") : button("查看原始声明", () => showJson(pointer)));
      return;
    }
    const grid = table(["权限名称", requested ? "用途" : "授权方式", requested ? "使用场景" : "可用级别", "配置"]);
    for (const [index, permission] of value.entries()) {
      const entry = pointer + "/" + index;
      const row = node("tr");
      const scene = permission?.usedScene;
      row.append(cell(typeof permission === "string" ? permission : permission?.name ?? "未声明"),
        cell(requested ? resource(permission?.reason, entry + "/reason") : permission?.grantMode),
        cell(requested ? [scene?.when, textList(scene?.abilities)].filter(Boolean).join(" · ") || null : permission?.availableLevel),
        cell(button("查看 JSON", () => showJson(entry))));
      grid.rows.append(row);
    }
    permissions.append(grid.wrapper);
  }

  function resource(value, pointer) {
    if (typeof value !== "string" || !/^\$[a-z]+:\S+$/i.test(value)) return value;
    const line = node("div", "module-resource");
    const link = button(value, async () => {
      link.disabled = true;
      try { await resolveResource(pointer, result); }
      finally { link.disabled = false; }
    });
    const result = node("div");
    result.setAttribute("aria-live", "polite");
    line.append(link, result);
    return line;
  }
}

function sourceEntry(path, source, openSource) {
  if (path == null) return "未声明";
  if (source.status === "exact") {
    const target = source.candidates[0];
    const link = button(path, () => openSource(target.sourceUnitKey));
    link.title = target.logicalPath;
    return link;
  }
  const text = node("div", "module-source-entry");
  text.append(node("span", "", path));
  if (source.status === "candidate") {
    const choices = node("details");
    choices.append(node("summary", "", "选择候选源码"));
    for (const target of source.candidates) choices.append(button(target.logicalPath, () => openSource(target.sourceUnitKey)));
    text.append(choices);
  } else text.append(node("span", "muted", "未匹配源码"));
  return text;
}
