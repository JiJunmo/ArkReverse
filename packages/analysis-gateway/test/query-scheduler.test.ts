import assert from "node:assert/strict";
import test from "node:test";
import { PluginError } from "@arkreverse/plugin-sdk";
import { QueryScheduler } from "../src/index.js";

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function tick(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

test("heavy queries serialize per project", async () => {
  const scheduler = new QueryScheduler();
  const first = deferred<number>();
  const second = deferred<number>();
  const started: string[] = [];
  let active = 0;
  let peak = 0;
  const run = async (key: string, gate: Promise<number>): Promise<number> => {
    started.push(key);
    active += 1;
    peak = Math.max(peak, active);
    const value = await gate;
    active -= 1;
    return value;
  };
  const a = scheduler.schedule({ projectHandle: "p1", key: "a", kind: "heavy" }, () => run("a", first.promise));
  const b = scheduler.schedule({ projectHandle: "p1", key: "b", kind: "heavy" }, () => run("b", second.promise));
  await tick();
  assert.deepEqual(started, ["a"]);
  first.resolve(1);
  assert.equal(await a, 1);
  await tick();
  assert.deepEqual(started, ["a", "b"]);
  second.resolve(2);
  assert.equal(await b, 2);
  assert.equal(peak, 1);
});

test("light queries run up to the configured concurrency", async () => {
  const scheduler = new QueryScheduler({ maxLightPerProject: 2 });
  const gates = [deferred<void>(), deferred<void>(), deferred<void>()];
  const started: string[] = [];
  const promises = gates.map((gate, index) =>
    scheduler.schedule({ projectHandle: "p1", key: `l${index}`, kind: "light" }, async () => {
      started.push(`l${index}`);
      await gate.promise;
    }),
  );
  await tick();
  assert.deepEqual(started, ["l0", "l1"]);
  gates[0]?.resolve();
  await promises[0];
  await tick();
  assert.deepEqual(started, ["l0", "l1", "l2"]);
  gates[1]?.resolve();
  gates[2]?.resolve();
  await Promise.all(promises);
});

test("identical in-flight queries are deduplicated", async () => {
  const scheduler = new QueryScheduler();
  const gate = deferred<string>();
  let calls = 0;
  const work = async (): Promise<string> => {
    calls += 1;
    return gate.promise;
  };
  const first = scheduler.schedule({ projectHandle: "p1", key: "same", kind: "light" }, work);
  const second = scheduler.schedule({ projectHandle: "p1", key: "same", kind: "light" }, work);
  assert.equal(first, second);
  gate.resolve("ok");
  assert.equal(await first, "ok");
  assert.equal(calls, 1);
  assert.equal(scheduler.inflight, 0);
});

test("heavy queries in different projects run independently", async () => {
  const scheduler = new QueryScheduler();
  const gate = deferred<void>();
  const started: string[] = [];
  const a = scheduler.schedule({ projectHandle: "p1", key: "a", kind: "heavy" }, async () => {
    started.push("p1");
    await gate.promise;
  });
  const b = scheduler.schedule({ projectHandle: "p2", key: "b", kind: "heavy" }, async () => {
    started.push("p2");
  });
  await b;
  assert.deepEqual(started, ["p1", "p2"]);
  gate.resolve();
  await a;
});

test("queued queries reject with CANCELLED when aborted", async () => {
  const scheduler = new QueryScheduler();
  const gate = deferred<void>();
  const running = scheduler.schedule({ projectHandle: "p1", key: "a", kind: "heavy" }, async () => {
    await gate.promise;
  });
  const controller = new AbortController();
  const queued = scheduler.schedule(
    { projectHandle: "p1", key: "b", kind: "heavy", signal: controller.signal },
    async () => {},
  );
  controller.abort();
  await assert.rejects(queued, (error: unknown) => error instanceof PluginError && error.code === "CANCELLED");
  gate.resolve();
  await running;
});

test("running queries observe the forwarded abort signal", async () => {
  const scheduler = new QueryScheduler();
  const controller = new AbortController();
  const observed = deferred<boolean>();
  const running = scheduler.schedule(
    { projectHandle: "p1", key: "a", kind: "heavy", signal: controller.signal },
    async signal => {
      await new Promise<void>(resolve => {
        signal.addEventListener("abort", () => {
          observed.resolve(signal.aborted);
          resolve();
        });
      });
    },
  );
  controller.abort();
  assert.equal(await observed.promise, true);
  await running;
});
