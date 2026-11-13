// Independent compiler patterns: no application modules, method IDs or SDK mocks.
export class ProtocolTask {
  async load(acquire, report, notify) {
    try {
      const store = await acquire();
      if (!store) { report("missing"); notify(null); return; }
      const rows = await store.query();
      report(rows.count);
      notify(rows);
    } catch (error) { report("caught:" + error.message); notify(null); }
  }
  async sequence(acquire, read, report) {
    try {
      const store = await acquire();
      if (!store) return;
      const first = await read("first");
      const second = await read("second");
      await store.write(first);
      await store.write(second);
      report("done");
    } catch (error) { report("caught:" + error.message); }
  }
  async update(store, state, report) {
    let result;
    try {
      result = store.query();
      if (!result.first()) store.insert();
      else if (result.value() !== state) store.update(state);
      report("done");
    } catch (error) { report("caught:" + error.message); }
    finally { if (result != null) result.close(); }
  }
}
