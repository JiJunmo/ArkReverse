import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentActivity, StateDatabase, SecurityAnalysisService, visibleModelText } from '../src/index.js';
import { appInfo, disassembly, startModelFixture } from './fixtures/model-http-fixture.js';

test('display extractor includes public reasoning/text and excludes signatures and opaque thinking', () => {
  assert.deepEqual(visibleModelText({ additional_kwargs: { reasoning_content: '公开思考', encrypted_content: 'private' }, content: [
    { type: 'thinking', thinking: '过程', signature: 'secret' }, { type: 'redacted_thinking', data: 'private' },
    { type: 'reasoning', summary: [{ type: 'summary_text', text: '摘要' }] }, { type: 'text', text: '结果' },
  ] }), { reasoning: '公开思考过程摘要', assistant: '结果' });
});

test('journal pages preserve all text, deduplicate task receipts and isolate runs', () => {
  const db = StateDatabase.open(':memory:');
  try {
    const activity = new AgentActivity({ database: db, runId: 'run', taskId: 'one', componentTaskId: 'one',
      context: () => ({ stepKey: 'step', phase: 'discover', role: 'component', payload: { roundNo: 1 } }) });
    activity.begin(); activity.begin();
    const all = 'a'.repeat(3999) + '🔎'.repeat(5000);
    activity.emit('request', 'reasoning', all);
    new AgentActivity({ ...activity.options, runId: 'other' }).emit('other', 'assistant', 'hidden');
    let cursor = 0, output = '', tasks = 0;
    do {
      const page = db.activityPage('run', cursor, 2);
      for (const event of page.events) { if (event.kind === 'reasoning') output += event.text; if (event.kind === 'task') tasks++; }
      assert.ok(page.nextCursor > cursor); cursor = page.nextCursor;
      if (!page.hasMore) break;
    } while (true);
    assert.equal(output, all); assert.equal(tasks, 1); assert.deepEqual(db.activityPage('run', cursor).events, []);
  } finally { db.close(); }
});

test('real SSE exposes partial reasoning before completion; cancel retains text without executing partial tool arguments', { timeout: 20_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ark-live-chat-'));
  const model = await startModelFixture({ reasoning: '先核对暴露入口，再读取原始字节码，追踪外部参数是否进入敏感文件操作。'.repeat(8), chunkDelayMs: 80 });
  const context = { projectHandle: 'project', snapshotId: 'snapshot', attachmentEpoch: 'epoch', storageRoot: directory };
  let disassemblyCalls = 0;
  const host = { requestHost: async (method: string, payload: unknown) => {
    if (method === 'secrets.resolve') return 'fixture-key-not-real';
    if (method === 'project.check') return context;
    const tool = (payload as { tool: string }).tool;
    if (tool === 'arkreverse_get_disassembly') disassemblyCalls++;
    return { schemaVersion: 1, snapshotId: context.snapshotId, queryKey: tool, evidence: [],
      coverage: { complete: true, truncated: false, nextCursor: null, gaps: [] }, data: tool === 'arkreverse_get_app_info' ? appInfo() : disassembly() };
  } };
  let service = new SecurityAnalysisService({ storageRoot: directory, host });
  try {
    const profile = { id: 'live', revision: 1, provider: 'openai-compatible', endpoint: model.url, modelId: 'mock-agent', credentialRef: 'fixture',
      contextWindow: 128000, capabilities: { tools: true, streaming: true }, limits: { concurrency: 1 } };
    const entries = await service.request('entries.list', {}, context) as { components: { componentId: string }[] };
    const { runId } = await service.request('runs.start', { profile, componentIds: entries.components.map(c => c.componentId) }, context) as { runId: string };
    let page: Record<string, any> = {};
    for (let i = 0; i < 100; i++) {
      page = await service.request('runs.activity', { runId }, context) as Record<string, any>;
      if (page.events.some((event: any) => event.kind === 'reasoning')) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.ok(page.events.some((event: any) => event.kind === 'reasoning'), JSON.stringify(page));
    assert.equal(page.events.some((event: any) => event.kind === 'model-end'), false, 'Must be visible while the provider is still generating');
    assert.equal(disassemblyCalls, 0, 'Partial tool arguments must not execute');
    assert.equal(model.requests[0]!.stream, true);
    await service.request('runs.cancel', { runId }, context);
    const after = await service.request('runs.activity', { runId }, context) as Record<string, any>;
    assert.equal(after.state, 'cancelled');
    assert.ok(after.events.some((event: any) => event.kind === 'model-cancelled'));
    assert.ok(after.events.some((event: any) => event.kind === 'reasoning'));
    assert.equal(after.events.some((event: any) => event.kind === 'model-end'), false);
    const run = await service.request('runs.get', { runId }, context) as Record<string, any>;
    assert.equal(run.components[0].roundsCompleted, 0);
    assert.equal(disassemblyCalls, 0);
    await service.close(); service = new SecurityAnalysisService({ storageRoot: directory, host });
    const persisted = await service.request('runs.activity', { runId }, context) as Record<string, any>;
    assert.deepEqual(persisted.events, after.events);
    assert.deepEqual((await service.request('runs.activity', { runId, after: after.nextCursor }, context) as Record<string, any>).events, []);
    await service.request('runs.delete', { runId }, context);
    await assert.rejects(service.request('runs.activity', { runId }, context), /不存在/);
  } finally { await service.close(); await model.close(); await rm(directory, { recursive: true, force: true }); }
});
