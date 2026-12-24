const test = require("node:test");
const assert = require("node:assert");
const { createClient } = require("..");
const { createScope, runInScope } = require("../lib/scope");

function setup(config = {}) {
  const events = [];
  const client = createClient({ serviceName: "svc", sender: async (event) => events.push(event), ...config });
  return { client, events };
}
const draft = (extra = {}) => ({ module: "m", method: "GET", path: "/p", transport: "http", status_code: 200, duration: 12.7, scope: createScope(), ...extra });
const info = { transport: "http", method: "GET", path: "/p", route: "", header: () => undefined };
const actorInput = { header: () => undefined, user: { name: "u" } };

async function send(client, events, extra) {
  client.publish(draft(extra), info, actorInput);
  await client.shutdown(1000);
  return events[0];
}

test("publish adds service, trace, actor and timestamp, and omits empty fields", async () => {
  const { client, events } = setup();
  const scope = createScope();
  const event = await send(client, events, { scope, route: "", request_params: {}, request_bytes: 0 });
  assert.strictEqual(event.service, "svc");
  assert.strictEqual(event.trace_id, scope.traceId);
  assert.strictEqual(event.span_id, scope.spanId);
  assert.deepStrictEqual(event.actor, { user_name: "u" });
  assert.match(event.timestamp, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  for (const key of ["source", "route", "request_params", "request_bytes", "parent_span_id", "error", "scope", "duration"]) {
    assert.ok(!(key in event), key);
  }
});

test("source uses Go field names and defaults the host", async () => {
  const { client, events } = setup({ source: { instanceId: "s1", environment: "prod" } });
  const event = await send(client, events);
  assert.strictEqual(event.source.instance_id, "s1");
  assert.strictEqual(event.source.environment, "prod");
  assert.ok(event.source.host);
});

test("duration is in microseconds under 1 ms", async () => {
  const fast = setup();
  const a = await send(fast.client, fast.events, { duration: 0.4 });
  assert.deepStrictEqual([a.duration_us, a.duration_ms], [400, undefined]);
  const slow = setup();
  const b = await send(slow.client, slow.events);
  assert.deepStrictEqual([b.duration_us, b.duration_ms], [undefined, 12]);
});

test("redacts and limits every payload", async () => {
  const { client, events } = setup({ capture: { maxRequestBytes: 20 }, maxResponseBytes: 40 });
  const event = await send(client, events, {
    request_params: { query: { token: "q" }, path_params: { pin: "1" }, body: { password: "p", note: "x".repeat(50) } },
    response_body: { access_token: "a" },
    error: { message: "m", context: { otp: "1" }, response: { secret: "s" } },
  });
  assert.strictEqual(event.request_params.query.token, "[REDACTED]");
  assert.strictEqual(event.request_params.path_params.pin, "[REDACTED]");
  assert.strictEqual(event.request_params.body._truncated, true);
  assert.ok(!JSON.stringify(event).includes('"p"'));
  assert.deepStrictEqual(event.response_body, { access_token: "[REDACTED]" });
  assert.deepStrictEqual(event.error, { message: "m", context: { otp: "[REDACTED]" }, response: { secret: "[REDACTED]" } });
});

test("capture switches", async () => {
  const payloads = { request_params: { query: { a: "1" }, body: { b: 1 }, metadata: { c: "2" } }, response_body: { d: 1 }, error: { message: "m", response: { e: 1 } } };
  const none = setup({ capture: { requestBody: false, responseBody: false, metadata: false } });
  const a = await send(none.client, none.events, payloads);
  assert.deepStrictEqual(a.request_params, { query: { a: "1" } });
  assert.ok(!("response_body" in a));
  assert.deepStrictEqual(a.error, { message: "m" });
  const errorsOnly = setup({ capture: { responseBody: "errors" } });
  const b = await send(errorsOnly.client, errorsOnly.events, payloads);
  assert.ok(!("response_body" in b));
  assert.deepStrictEqual(b.error.response, { e: 1 });
});

test("resolvers override, and a throwing resolver does not lose the event", async () => {
  const good = setup({ tenantResolver: () => "t9", attributeResolver: () => ({ nik: "1" }) });
  const a = await send(good.client, good.events);
  assert.deepStrictEqual([a.actor.tenant_hub_id, a.actor.attributes], ["t9", { nik: "1" }]);
  const errors = [];
  const boom = () => { throw new Error("x"); };
  const bad = setup({ tenantResolver: boom, attributeResolver: boom, onError: (e) => errors.push(e.message) });
  const b = await send(bad.client, bad.events);
  assert.strictEqual(b.service, "svc");
  assert.strictEqual(errors.length, 2);
});

test("disabled sends nothing; no destination warns once and never throws", async (t) => {
  const off = setup({ disabled: true });
  assert.strictEqual(await send(off.client, off.events), undefined);
  const warn = t.mock.method(console, "warn", () => {});
  const client = createClient({ serviceName: "svc" });
  client.publish(draft(), info, actorInput);
  client.publish(draft(), info, actorInput);
  await client.shutdown(100);
  assert.strictEqual(warn.mock.callCount(), 1);
});

test("setError and traceHeaders use the current scope", () => {
  const { client } = setup();
  assert.deepStrictEqual(client.traceHeaders(), {});
  client.setError({ message: "ignored outside a request" });
  const scope = createScope();
  runInScope(scope, () => {
    client.setError({ message: "m" });
    assert.deepStrictEqual(client.traceHeaders(), { traceparent: `00-${scope.traceId}-${scope.spanId}-01` });
  });
  assert.strictEqual(scope.message, "m");
});
