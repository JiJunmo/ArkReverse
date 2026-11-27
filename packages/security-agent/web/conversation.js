const activeStates = new Set(['preparing', 'analyzing', 'correlating', 'verifying', 'reporting']);
const phases = { audit: '安全审计', discover: '风险发现', trace: '链路追踪', verify: '独立验证' };
const node = (tag, content = '', cls = '') => { const el = document.createElement(tag); el.textContent = content; el.className = cls; return el; };

/** Incremental, display-only journal. DOM and scroll survive report refreshes. */
export function createConversation({ runId, request, inspect }) {
  const root = node('section', '', 'conversation'); root.dataset.conversation = '';
  const toolbar = node('div', '', 'chat-toolbar'), filter = document.createElement('select');
  filter.setAttribute('aria-label', '筛选 Agent'); filter.add(new Option('全部 Agent', ''));
  const thinking = document.createElement('input'); thinking.type = 'checkbox'; thinking.checked = true;
  const thinkingLabel = node('label', '', 'chat-check'); thinkingLabel.append(thinking, node('span', '显示思考'));
  const follow = node('button', '跟随最新'); follow.type = 'button'; follow.setAttribute('aria-pressed', 'true');
  toolbar.append(node('strong', 'Agent 对话'), filter, thinkingLabel, follow);
  const status = node('div', '正在读取运行记录…', 'chat-status'); status.setAttribute('role', 'status');
  const feed = node('div', '', 'chat-feed'); feed.setAttribute('role', 'log'); feed.setAttribute('aria-live', 'off'); feed.setAttribute('aria-label', 'Agent 运行对话');
  // Live announcement is limited to status changes; token-by-token speech is unusable.
  const empty = node('p', '等待 Agent 启动。服务未返回公开思考文本时，将显示执行状态和工具调用。', 'empty'); feed.append(empty);
  root.append(toolbar, status, feed);
  const cards = new Map(), components = new Map();
  let layoutFrame;
  function fit() {
    cancelAnimationFrame(layoutFrame);
    layoutFrame = requestAnimationFrame(() => {
      if (disposed || !visible || !root.isConnected) return;
      const main = root.closest('main'); if (!main) return;
      const top = feed.getBoundingClientRect().top - main.getBoundingClientRect().top + main.scrollTop;
      feed.style.height = `${Math.max(180, Math.min(760, main.clientHeight - top - 56))}px`; scroll();
    });
  }
  const observer = new ResizeObserver(fit); observer.observe(toolbar);
  window.addEventListener('resize', fit);
  let cursor = 0, timer, clock, disposed = false, fetching = false, visible = true, running = true, following = true, knownState;
  function scroll() { if (following && visible) feed.scrollTop = feed.scrollHeight; }
  function filtering() {
    for (const card of cards.values()) card.el.hidden = !!filter.value && card.componentTaskId !== filter.value;
    root.classList.toggle('hide-thinking', !thinking.checked); scroll();
  }
  filter.addEventListener('change', filtering); thinking.addEventListener('change', filtering);
  function setFollow(value) { following = value; follow.setAttribute('aria-pressed', String(value)); follow.textContent = value ? '跟随最新' : '回到最新'; }
  follow.addEventListener('click', () => { setFollow(true); scroll(); });
  feed.addEventListener('scroll', () => {
    // Layout and content updates can also emit scroll events. Once paused,
    // only the explicit "回到最新" action should resume following.
    if (following && feed.scrollHeight - feed.scrollTop - feed.clientHeight > 55) setFollow(false);
  }, { passive: true });
  function cardFor(event) {
    let card = cards.get(event.messageId); if (card) return card;
    empty.remove();
    const el = node('article', '', `chat-message ${event.kind === 'task' ? 'chat-task' : event.kind.startsWith('tool-') ? 'chat-tool' : 'chat-agent'}`);
    const header = node('div', '', 'chat-message-header');
    const title = node('strong'), time = node('time', new Date(event.createdAt).toLocaleTimeString()); time.dateTime = event.createdAt;
    header.append(title, time); el.append(header);
    card = { el, title, componentTaskId: event.componentTaskId, taskId: event.taskId, details: event.details ?? {}, started: Date.parse(event.createdAt), state: 'pending', text: '', thoughtText: '' };
    cards.set(event.messageId, card); feed.append(el); label(card);
    el.hidden = !!filter.value && event.componentTaskId !== filter.value;
    return card;
  }
  function label(card) {
    const name = components.get(card.componentTaskId) ?? 'Agent';
    const role = card.details.role === 'verifier' || card.details.phase === 'verify' ? '独立验证' : phases[card.details.phase] ?? '分析';
    card.title.textContent = `${name} · ${card.details.callKind === 'summary' ? '记忆整理' : role}`;
  }
  function pre(card, key, cls) { if (!card[key]) { card[key] = node('pre', '', cls); card.el.append(card[key]); } return card[key]; }
  function model(card) {
    if (card.wait) return;
    card.wait = node('p', '', 'chat-wait muted'); card.el.append(card.wait);
    card.audit = node('button', '查看本次输入', 'chat-audit'); card.audit.type = 'button';
    card.audit.addEventListener('click', () => inspect(card.taskId, card.requestRef).catch(error => { status.textContent = error.message; }));
    if (card.requestRef) card.el.append(card.audit);
  }
  function resultSummary(card) {
    try {
      const value = JSON.parse(card.text);
      if (!value || typeof value !== 'object') return;
      const parts = [];
      for (const [key, label] of [['candidates', '风险候选'], ['traces', '分析链路'], ['findings', '漏洞候选'], ['pendingWork', '待办']]) if (Array.isArray(value[key])) parts.push(`${value[key].length} 个${label}`);
      if (value.status) parts.push(`验证状态：${value.status}`);
      if (!parts.length) return;
      const fold = document.createElement('details'); fold.className = 'chat-raw'; fold.append(node('summary', '完整结构化输出'), card.output);
      card.el.insertBefore(node('p', parts.join(' · '), 'chat-result'), card.wait); card.el.insertBefore(fold, card.wait);
      if (value.reason) fold.before(node('p', String(value.reason)));
    } catch { /* Output is still plain text or incomplete: keep exact text. */ }
  }
  function apply(event) {
    const card = cardFor(event), details = event.details ?? {};
    card.details = { ...card.details, ...details }; card.requestRef ??= details.requestRef ?? (event.messageId.startsWith('request:') ? event.messageId : null); label(card);
    if (event.kind === 'task') pre(card, 'body', 'chat-task-body').append(document.createTextNode(event.text));
    else if (event.kind === 'model-start') { model(card); card.state = 'pending'; }
    else if (event.kind === 'reasoning') {
      model(card);
      if (!card.thought) {
        card.thought = document.createElement('details'); card.thought.className = 'chat-thought'; card.thought.open = true;
        card.thought.append(node('summary', '思考中 · 服务返回的思考文本')); card.thoughtBody = node('pre'); card.thought.append(card.thoughtBody);
        card.el.insertBefore(card.thought, card.wait);
      }
      card.thoughtText += event.text; card.thoughtBody.append(document.createTextNode(event.text));
    } else if (event.kind === 'assistant') {
      model(card); card.text += event.text; pre(card, 'output', 'chat-output').append(document.createTextNode(event.text));
    } else if (event.kind.startsWith('model-')) {
      model(card); card.state = event.kind === 'model-end' ? 'complete' : event.kind === 'model-cancelled' ? 'cancelled' : 'error';
      if (['length', 'max_tokens'].includes(details.finishReason)) { card.state = 'error'; event.text = '模型输出达到服务上限，响应不完整'; }
      card.wait.textContent = event.text; card.el.dataset.state = card.state;
      if (card.thought) card.thought.querySelector('summary').textContent = '思考过程 · 服务返回的思考文本';
      if (card.state === 'complete') resultSummary(card);
      if (!card.text && !card.thoughtText && card.state === 'complete') card.wait.textContent = '模型已返回工具请求或无文本响应';
    } else if (event.kind === 'tool-start') {
      pre(card, 'body', 'chat-tool-name').textContent = `↳ ${event.text}`;
      const fold = document.createElement('details'); fold.append(node('summary', '调用参数'), node('pre', String(details.args ?? ''))); card.el.append(fold);
      card.toolStatus = node('p', '正在调用…', 'muted'); card.el.append(card.toolStatus);
    } else if (event.kind === 'tool-end' || event.kind === 'tool-error') {
      if (card.toolStatus) card.toolStatus.textContent = event.text;
      else card.el.append(node('p', event.text, 'muted'));
      const fold = document.createElement('details'); fold.append(node('summary', event.kind === 'tool-error' ? '错误信息' : '返回结果预览'), node('pre', String(details.preview ?? event.text))); card.el.append(fold);
      card.state = event.kind === 'tool-error' ? 'error' : 'complete'; card.el.dataset.state = card.state;
    } else pre(card, 'body', 'chat-status-body').append(document.createTextNode(event.text));
  }
  function tick() {
    for (const card of cards.values()) if (card.wait && card.state === 'pending') {
      const seconds = Math.max(0, Math.floor((Date.now() - card.started) / 1000));
      card.wait.textContent = running ? `${card.thoughtText ? '正在思考' : card.text ? '正在输出' : '等待模型返回'} · ${seconds} 秒`
        : '请求已结束，未保存完整响应；已返回片段保留在此。';
    }
  }
  async function poll() {
    if (disposed || fetching || !visible) return;
    clearTimeout(timer); fetching = true;
    try {
      const page = await request('runs.activity', { runId, after: cursor }); if (disposed) return;
      for (const event of page.events) apply(event);
      cursor = page.nextCursor; running = activeStates.has(page.state);
      status.textContent = running ? '● 正在运行 · 思考、输出和工具调用实时更新' : `${({ completed: '已完成', cancelled: '已取消', partial: '未完成', paused: '已暂停', interrupted: '已中断', failed: '失败' })[page.state] ?? page.state} · 运行记录已保存，可筛选 Agent 回看对话`;
      if (!cards.size) empty.textContent = running ? '等待模型返回。未公开思考文本的模型会显示执行状态和工具调用。' : '这条记录没有可展示的模型文本，请查看分析结果与原始响应。';
      tick(); scroll();
      if (page.hasMore || running) timer = setTimeout(poll, page.hasMore ? 0 : 300);
    } catch (error) {
      if (!disposed) { status.textContent = `对话读取失败：${error.message}；稍后重试`; timer = setTimeout(poll, 2000); }
    } finally { fetching = false; }
  }
  clock = setInterval(tick, 1000);
  return { root,
    update(run) {
      fit();
      for (const component of run.components) if (!components.has(component.taskId)) { components.set(component.taskId, component.name); filter.add(new Option(component.name, component.taskId)); }
      for (const card of cards.values()) label(card);
      if (knownState !== run.state) { knownState = run.state; running = activeStates.has(run.state); if (!fetching) void poll(); }
    },
    setVisible(value) { visible = value; clearTimeout(timer); if (visible) { fit(); scroll(); void poll(); } },
    dispose() { disposed = true; clearTimeout(timer); clearInterval(clock); cancelAnimationFrame(layoutFrame); observer.disconnect(); window.removeEventListener('resize', fit); }
  };
}
