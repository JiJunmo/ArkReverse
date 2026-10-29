self.addEventListener("message", (event) => {
  const graph = event.data?.graph ?? { nodes: [], edges: [], entryNodeId: null };
  const width = finite(event.data?.width, 700);
  const nodeWidth = finite(event.data?.nodeWidth, 170);
  const nodeHeight = finite(event.data?.nodeHeight, 48);
  const gapX = finite(event.data?.gapX, 38);
  const gapY = finite(event.data?.gapY, 34);
  const outgoing = new Map(graph.nodes.map((node) => [node.id, []]));
  const incoming = new Map(graph.nodes.map((node) => [node.id, []]));
  for (const edge of graph.edges) {
    outgoing.get(edge.from)?.push(edge.to);
    incoming.get(edge.to)?.push(edge.from);
  }

  const level = new Map();
  const queue = [];
  if (graph.entryNodeId !== null && outgoing.has(graph.entryNodeId)) {
    level.set(graph.entryNodeId, 0);
    queue.push(graph.entryNodeId);
  }
  for (let index = 0; index < queue.length; index += 1) {
    const current = queue[index];
    const nextLevel = level.get(current) + 1;
    for (const next of outgoing.get(current) ?? []) {
      if (level.has(next)) continue;
      level.set(next, nextLevel);
      queue.push(next);
    }
  }

  // Keep disconnected components compact instead of placing every node on a separate row.
  let componentLevel = Math.max(0, ...level.values()) + 1;
  const unassigned = new Set(graph.nodes.filter((node) => !level.has(node.id)).map((node) => node.id));
  while (unassigned.size > 0) {
    const start = unassigned.values().next().value;
    const component = [start];
    unassigned.delete(start);
    for (let index = 0; index < component.length; index += 1) {
      const current = component[index];
      for (const next of [...(outgoing.get(current) ?? []), ...(incoming.get(current) ?? [])]) {
        if (!unassigned.has(next)) continue;
        unassigned.delete(next);
        component.push(next);
      }
    }
    for (const id of component) level.set(id, componentLevel);
    componentLevel += 1;
  }

  const groups = new Map();
  for (const node of graph.nodes) {
    const depth = level.get(node.id) ?? componentLevel;
    if (!groups.has(depth)) groups.set(depth, []);
    groups.get(depth).push(node.id);
  }
  const padding = 12;
  const columns = Math.max(1, Math.floor((width - padding * 2 + gapX) / (nodeWidth + gapX)));
  const positions = [];
  let rowIndex = 0;
  for (const [, ids] of [...groups.entries()].sort((left, right) => left[0] - right[0])) {
    for (let start = 0; start < ids.length; start += columns) {
      const row = ids.slice(start, start + columns);
      const rowWidth = row.length * nodeWidth + Math.max(0, row.length - 1) * gapX;
      const startX = Math.max(padding, (width - rowWidth) / 2);
      row.forEach((nodeId, index) => positions.push({
        nodeId,
        x: startX + index * (nodeWidth + gapX),
        y: padding + rowIndex * (nodeHeight + gapY),
      }));
      rowIndex += 1;
    }
  }
  self.postMessage({ width, height: Math.max(100, padding + rowIndex * (nodeHeight + gapY)), positions });
});

function finite(value, fallback) {
  return Number.isFinite(value) ? value : fallback;
}
