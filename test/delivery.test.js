const test = require("node:test");
const assert = require("node:assert");
const { createDelivery, httpSender } = require("../lib/delivery");
const { fakeIngest, until } = require("./helpers");

function setup(url, options = {}) {
  const errors = [];
  const delivery = createDelivery({
    send: httpSender({ ingestionUrl: url, apiKey: "k" }),
    retryBackoffMs: 5,
    onError: (err) => errors.push(err.message),
    ...options,
  });
  return { delivery, errors };
}

test("posts JSON with the ingest key", async () => {
  const ingest = await fakeIngest();
  const { delivery } = setup(ingest.url + "/");
  delivery.enqueue({ service: "s" });
  assert.strictEqual(await delivery.shutdown(2000), true);
  assert.deepStrictEqual(ingest.events, [{ service: "s" }]);
  assert.strictEqual(ingest.requests[0].url, "/api/logs");
  assert.strictEqual(ingest.requests[0].headers["x-ingest-key"], "k");
  assert.strictEqual(ingest.requests[0].headers["content-type"], "application/json");
  await ingest.close();
});

for (const status of [500, 408, 429]) {
  test(`retries ${status} then succeeds`, async () => {
    const ingest = await fakeIngest([status]);
    const { delivery, errors } = setup(ingest.url);
    delivery.enqueue({ service: "s" });
    await until(() => ingest.events.length === 1);
    assert.strictEqual(ingest.requests.length, 2);
    assert.deepStrictEqual(errors, []);
    await ingest.close();
  });
}

test("does not retry 400", async () => {
  const ingest = await fakeIngest([400]);
  const { delivery, errors } = setup(ingest.url);
  delivery.enqueue({ service: "s" });
  await until(() => errors.length === 1);
  await delivery.shutdown(1000);
  assert.strictEqual(ingest.requests.length, 1);
  await ingest.close();
});

test("gives up after maxRetries", async () => {
  const ingest = await fakeIngest([500, 500, 500]);
  const { delivery, errors } = setup(ingest.url, { maxRetries: 2 });
  delivery.enqueue({ service: "s" });
  await until(() => errors.length === 1);
  assert.strictEqual(ingest.requests.length, 3);
  await ingest.close();
});

test("drops when the queue is full", async () => {
  const errors = [];
  const delivery = createDelivery({
    send: () => new Promise(() => {}), queueSize: 2, concurrency: 1,
    onError: (err) => errors.push(err.message),
  });
  for (let i = 0; i < 20; i++) delivery.enqueue({ i });
  assert.strictEqual(errors.length, 17);
  assert.strictEqual(errors[0], "accesslog: send queue full, event dropped");
  await delivery.shutdown(10);
});

test("shutdown returns within its timeout when ingestion hangs", async () => {
  const delivery = createDelivery({ send: () => new Promise(() => {}), onError: () => {} });
  delivery.enqueue({});
  const start = Date.now();
  assert.strictEqual(await delivery.shutdown(100), false);
  assert.ok(Date.now() - start < 500);
});

test("shutdown does not wait out a retry delay, and later events are dropped", async () => {
  const errors = [];
  let attempts = 0;
  const delivery = createDelivery({
    send: async () => { attempts++; throw new Error("down"); },
    retryBackoffMs: 60000, onError: (err) => errors.push(err.message),
  });
  delivery.enqueue({});
  await until(() => attempts === 1);
  assert.strictEqual(await delivery.shutdown(500), true);
  delivery.enqueue({});
  assert.deepStrictEqual(errors, ["down", "accesslog: client is shut down, event dropped"]);
});

test("a throwing send or onError does not reject", async () => {
  let calls = 0;
  const delivery = createDelivery({
    send: () => { calls++; throw new Error("sync"); },
    maxRetries: 0, onError: () => { throw new Error("hook"); },
  });
  delivery.enqueue({});
  delivery.enqueue({});
  assert.strictEqual(await delivery.shutdown(1000), true);
  assert.strictEqual(calls, 2);
});

test("an onError that rejects is ignored", async () => {
  const seen = [];
  const listener = (reason) => seen.push(reason);
  process.on("unhandledRejection", listener);
  const delivery = createDelivery({
    send: async () => { throw new Error("down"); }, maxRetries: 0,
    onError: async () => { throw new Error("hook"); },
  });
  delivery.enqueue({});
  await delivery.shutdown(500);
  await new Promise((resolve) => setTimeout(resolve, 20));
  process.off("unhandledRejection", listener);
  assert.strictEqual(seen.length, 0);
});
