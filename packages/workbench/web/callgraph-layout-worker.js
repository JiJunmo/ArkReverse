self.addEventListener("message", (event) => {
  const nodes = Array.isArray(event.data?.nodes) ? event.data.nodes : [];
  const width = Number.isFinite(event.data?.width) ? Math.max(720, event.data.width) : 720;
  const nodeWidth = 176, nodeHeight = 50, gapX = 28, gapY = 34, padding = 18;
  const columns = Math.max(1, Math.floor((width - padding * 2 + gapX) / (nodeWidth + gapX)));
  const groups = new Map();
  for (const node of nodes) {
    const distance = Number.isSafeInteger(node.distance) ? node.distance : 0;
    if (!groups.has(distance)) groups.set(distance, []);
    groups.get(distance).push(node);
  }
  const positions = []; let y = padding;
  for (const [, group] of [...groups.entries()].sort((a, b) => a[0] - b[0])) {
    group.sort((a, b) => String(a.displayName).localeCompare(String(b.displayName)));
    for (let start = 0; start < group.length; start += columns) {
      const row = group.slice(start, start + columns);
      const rowWidth = row.length * nodeWidth + Math.max(0, row.length - 1) * gapX;
      const x = Math.max(padding, (width - rowWidth) / 2);
      row.forEach((node, index) => positions.push({ nodeId: node.nodeId,
        x: x + index * (nodeWidth + gapX), y }));
      y += nodeHeight + gapY;
    }
  }
  self.postMessage({ width, height: Math.max(84, y - gapY + padding), positions });
});
