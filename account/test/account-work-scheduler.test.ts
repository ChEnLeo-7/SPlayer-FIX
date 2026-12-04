import assert from "node:assert/strict";
import test from "node:test";
import { createCoalescedAccountWork } from "../../src/utils/accountWorkScheduler";

const barrier = () => {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
};
const unexpectedError = (error: unknown) => {
  throw error;
};

test("a burst waits for the timer and reads only the latest state", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let state = 0;
  const seen: number[] = [];
  const scheduler = createCoalescedAccountWork(async () => {
    seen.push(state);
  }, unexpectedError);
  for (state = 1; state <= 100; state++) scheduler.request();
  state = 100;
  assert.deepEqual(seen, []);
  t.mock.timers.tick(39);
  assert.deepEqual(seen, []);
  t.mock.timers.tick(1);
  await scheduler.flush();
  assert.deepEqual(seen, [100]);
  t.mock.timers.tick(100);
  await scheduler.flush();
  assert.deepEqual(seen, [100]);
});

test("requests during background work produce exactly one latest-state followup", async () => {
  const entered = barrier();
  const blocked = barrier();
  const followedUp = barrier();
  let state = 1;
  const seen: number[] = [];
  let active = 0;
  const scheduler = createCoalescedAccountWork(
    async () => {
      assert.equal(++active, 1);
      seen.push(state);
      if (seen.length === 1) {
        entered.release();
        await blocked.promise;
      } else followedUp.release();
      active--;
    },
    unexpectedError,
    0,
  );
  scheduler.request();
  await entered.promise;
  for (state = 2; state <= 20; state++) scheduler.request();
  state = 20;
  blocked.release();
  await followedUp.promise;
  await scheduler.flush();
  assert.deepEqual(seen, [1, 20]);
});

test("flush cancels the timer and concurrent flushes drain requests during every pass", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const entered = [barrier(), barrier(), barrier()];
  const blocked = [barrier(), barrier(), barrier()];
  let calls = 0;
  const scheduler = createCoalescedAccountWork(
    async () => {
      const index = calls++;
      entered[index].release();
      await blocked[index].promise;
    },
    unexpectedError,
    500,
  );
  scheduler.request();
  const firstFlush = scheduler.flush();
  const secondFlush = scheduler.flush();
  assert.equal(firstFlush, secondFlush);
  let finished = false;
  void firstFlush.then(() => {
    finished = true;
  });
  for (let i = 0; i < 3; i++) {
    await entered[i].promise;
    assert.equal(finished, false);
    if (i < 2) {
      scheduler.request();
      scheduler.request();
    }
    blocked[i].release();
  }
  await Promise.all([firstFlush, secondFlush]);
  assert.equal(calls, 3);
  t.mock.timers.tick(1000);
  await scheduler.flush();
  assert.equal(calls, 3);
});

test("requests immediately after completion are not lost", async () => {
  let calls = 0;
  const scheduler = createCoalescedAccountWork(
    async () => {
      calls++;
    },
    unexpectedError,
    1000,
  );
  for (let i = 0; i < 10; i++) {
    scheduler.request();
    await scheduler.flush();
  }
  assert.equal(calls, 10);
});

test("flush rejects failures and permits an explicit retry without another request", async () => {
  const failure = new Error("failed work");
  let calls = 0;
  const errors: unknown[] = [];
  const scheduler = createCoalescedAccountWork(
    async () => {
      if (++calls === 1) throw failure;
    },
    (error) => {
      errors.push(error);
    },
  );
  scheduler.request();
  await assert.rejects(scheduler.flush(), (error) => error === failure);
  assert.deepEqual(errors, []);
  await scheduler.flush();
  assert.equal(calls, 2);
});

test("background failures reach onError and a subsequent request retries", async () => {
  const failure = new Error("background failure");
  const reported = barrier();
  let calls = 0;
  const errors: unknown[] = [];
  const scheduler = createCoalescedAccountWork(
    async () => {
      if (++calls === 1) throw failure;
    },
    (error) => {
      errors.push(error);
      reported.release();
    },
    0,
  );
  scheduler.request();
  await reported.promise;
  assert.deepEqual(errors, [failure]);
  scheduler.request();
  await scheduler.flush();
  assert.equal(calls, 2);
});

test("flush joining background work rejects its error", async () => {
  const entered = barrier();
  const blocked = barrier();
  const reported = barrier();
  const failure = new Error("joined failure");
  const scheduler = createCoalescedAccountWork(
    async () => {
      entered.release();
      await blocked.promise;
      throw failure;
    },
    () => {
      reported.release();
    },
    0,
  );
  scheduler.request();
  await entered.promise;
  const rejection = assert.rejects(scheduler.flush(), (error) => error === failure);
  blocked.release();
  await rejection;
  await reported.promise;
  scheduler.cancel();
  await scheduler.flush();
});

test("cancel drops a pending timer and queued followup but does not abort running work", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const entered = barrier();
  const blocked = barrier();
  let calls = 0;
  const scheduler = createCoalescedAccountWork(async () => {
    calls++;
    entered.release();
    await blocked.promise;
  }, unexpectedError);
  scheduler.request();
  scheduler.cancel();
  t.mock.timers.tick(100);
  await scheduler.flush();
  assert.equal(calls, 0);
  scheduler.request();
  const draining = scheduler.flush();
  await entered.promise;
  scheduler.request();
  scheduler.cancel();
  blocked.release();
  await draining;
  assert.equal(calls, 1);
  scheduler.request();
  await scheduler.flush();
  assert.equal(calls, 2);
});

test("cancel during failed work does not restore discarded dirty state", async () => {
  const entered = barrier();
  const blocked = barrier();
  let calls = 0;
  const scheduler = createCoalescedAccountWork(async () => {
    calls++;
    entered.release();
    await blocked.promise;
    throw new Error("cancelled failure");
  }, unexpectedError);
  scheduler.request();
  const rejection = assert.rejects(scheduler.flush(), /cancelled failure/u);
  await entered.promise;
  scheduler.request();
  scheduler.cancel();
  blocked.release();
  await rejection;
  await scheduler.flush();
  assert.equal(calls, 1);
});

test("a fresh request after cancellation survives an older failed pass", async () => {
  const entered = barrier();
  const blocked = barrier();
  let calls = 0;
  const scheduler = createCoalescedAccountWork(async () => {
    if (++calls === 1) {
      entered.release();
      await blocked.promise;
      throw new Error("old failure");
    }
  }, unexpectedError);
  scheduler.request();
  const rejection = assert.rejects(scheduler.flush(), /old failure/u);
  await entered.promise;
  scheduler.cancel();
  scheduler.request();
  blocked.release();
  await rejection;
  await scheduler.flush();
  assert.equal(calls, 2);
});
