const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");
const grpc = require("@grpc/grpc-js");
const loader = require("@grpc/proto-loader");
const { createClient } = require("..");
const { createScope, runInScope } = require("../lib/scope");
const { until, sleep } = require("./helpers");

const definition = loader.loadSync(path.join(__dirname, "fixtures", "test.proto"), { keepCase: true, defaults: false });
const { Echo } = grpc.loadPackageDefinition(definition).test;
const T = "a".repeat(32);
const open = [];
test.afterEach(() => open.splice(0).forEach((close) => close()));

async function start(handlers, config = {}) {
  const events = [];
  const client = createClient({ serviceName: "g", sender: async (e) => events.push(e), ...config });
  const server = new grpc.Server({ interceptors: [client.grpcServerInterceptor(grpc, "echo")] });
  const nothing = (call) => call.end?.();
  server.addService(Echo.service, {
    Unary: (call, done) => done(null, { name: call.request.name }),
    ServerStream: nothing, ClientStream: nothing, Bidi: nothing,
    ...handlers,
  });
  const port = await new Promise((resolve, reject) =>
    server.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(), (err, p) => (err ? reject(err) : resolve(p))));
  const stub = new Echo(`127.0.0.1:${port}`, grpc.credentials.createInsecure(), { interceptors: [client.grpcClientInterceptor(grpc)] });
  const metadata = (values = {}) => {
    const md = new grpc.Metadata();
    for (const [key, value] of Object.entries(values)) md.set(key, value);
    return md;
  };
  const unary = (message, md) => new Promise((resolve) => stub.Unary(message, metadata(md), (err, reply) => resolve({ err, reply })));
  const event = async () => { await until(() => events.length > 0); return events.shift(); };
  const close = () => { stub.close(); server.forceShutdown(); };
  open.push(close);
  return { events, client, stub, metadata, unary, event, close };
}

test("unary", async () => {
  const app = await start({});
  const { reply } = await app.unary({ name: "n", password: "p" }, { authorization: "Bearer x", traceparent: `00-${T}-${"b".repeat(16)}-01`, "x-request-id": "r1" });
  assert.strictEqual(reply.name, "n");
  const e = await app.event();
  assert.deepStrictEqual(
    [e.method, e.transport, e.path, e.route, e.handler, e.module, e.status_code, e.grpc_code],
    ["gRPC", "grpc", "/test.Echo/Unary", "/test.Echo/Unary", "Unary", "echo", 200, "OK"]);
  assert.deepStrictEqual(e.request_params.body, { name: "n", password: "[REDACTED]" });
  assert.strictEqual(e.request_params.metadata.authorization, "[REDACTED]");
  assert.ok(!("content-type" in e.request_params.metadata) && !("traceparent" in e.request_params.metadata));
  assert.deepStrictEqual([e.response_body, e.trace_id, e.request_id], [{ name: "n" }, T, "r1"]);
  assert.ok(!("stream" in e.request_params));
  app.close();
});

test("request code", async () => {
  const app = await start({});
  await app.unary({ request_code: "CREATE" });
  const e = await app.event();
  assert.deepStrictEqual([e.handler, e.request_code], ["Unary/CREATE", "CREATE"]);
  app.close();
});

test("errors", async () => {
  const app = await start({ Unary: (call, done) => done({ code: grpc.status.NOT_FOUND, details: "no such user" }) });
  await app.unary({});
  const e = await app.event();
  assert.deepStrictEqual([e.status_code, e.grpc_code, e.error.cause], [404, "NotFound", "no such user"]);
  app.close();
});

test("a cancelled call is one event with 499", async () => {
  let release;
  const app = await start({ Unary: (call, done) => { release = () => done(null, {}); } });
  const call = app.stub.Unary({}, () => {});
  await until(() => release);
  call.cancel();
  const e = await app.event();
  assert.deepStrictEqual([e.status_code, e.grpc_code], [499, "Canceled"]);
  release();
  await sleep(30);
  assert.strictEqual(app.events.length, 0);
  app.close();
});

test("setError and traceHeaders reach the handler's scope", async () => {
  let headers;
  let app;
  app = await start({
    Unary: async (call, done) => {
      await sleep(5);
      headers = app.client.traceHeaders();
      app.client.setError({ message: "could not save" });
      done({ code: grpc.status.INTERNAL, details: "boom" });
    },
  });
  await app.unary({}, { traceparent: `00-${T}-${"b".repeat(16)}-01` });
  const e = await app.event();
  assert.strictEqual(headers.traceparent, `00-${T}-${e.span_id}-01`);
  assert.deepStrictEqual([e.status_code, e.error.message, e.error.cause], [500, "could not save", "boom"]);
  app.close();
});

test("server, client and bidi streams", async () => {
  const contexts = [];
  let app;
  const seen = () => contexts.push(!!app.client.traceHeaders().traceparent);
  app = await start({
    ServerStream: (call) => { seen(); call.write({ name: "r1" }); call.write({ name: "r2" }); call.end(); },
    ClientStream: (call, done) => { call.on("data", seen); call.on("end", () => done(null, { name: "done" })); },
    Bidi: (call) => { call.on("data", (m) => { seen(); call.write({ name: m.name }); }); call.on("end", () => call.end()); },
  });
  const drain = (call) => new Promise((resolve) => { call.on("data", () => {}); call.on("end", resolve); });

  await drain(app.stub.ServerStream({ name: "q" }));
  const a = await app.event();
  assert.deepStrictEqual([a.handler, a.request_params.body, a.response_body], ["ServerStream", { name: "q" }, { name: "r1" }]);
  assert.deepStrictEqual(a.request_params.stream, { messages_received: 1, messages_sent: 2 });

  await new Promise((resolve) => {
    const call = app.stub.ClientStream(resolve);
    call.write({ name: "first", chunk: Buffer.from("abc") });
    call.write({ chunk: Buffer.from("de") });
    call.end();
  });
  const b = await app.event();
  assert.deepStrictEqual(b.request_params.body, { name: "first", chunk: "<3 bytes>" });
  assert.deepStrictEqual(b.request_params.stream, { messages_received: 2, messages_sent: 1, chunk_count: 2, total_bytes: 5 });

  const bidi = app.stub.Bidi();
  const ended = drain(bidi);
  bidi.write({ name: "x" });
  bidi.write({ name: "y" });
  bidi.end();
  await ended;
  const c = await app.event();
  assert.deepStrictEqual([c.request_params.body, c.response_body, c.request_params.stream], [{ name: "x" }, { name: "x" }, { messages_received: 2, messages_sent: 2 }]);
  assert.ok(contexts.length >= 5 && contexts.every(Boolean), String(contexts));
  app.close();
});

test("health is skipped by default; skipMethods replaces the list; metadata can be off", async () => {
  const skipped = await start({}, { skipMethods: (method) => method === "/test.Echo/Unary" });
  await skipped.unary({});
  const off = await start({}, { capture: { metadata: false } });
  await off.unary({ name: "n" }, { "x-a": "1" });
  assert.deepStrictEqual((await off.event()).request_params, { body: { name: "n" } });
  await sleep(20);
  assert.strictEqual(skipped.events.length, 0);
  const { defaultSkip } = require("../lib/grpc");
  assert.ok(defaultSkip("/grpc.health.v1.Health/Check"));
  assert.ok(defaultSkip("/grpc.reflection.v1alpha.ServerReflection/ServerReflectionInfo"));
  skipped.close();
  off.close();
});

test("the client interceptor adds traceparent only inside a request", async () => {
  const seen = [];
  const app = await start({ Unary: (call, done) => { seen.push(call.metadata.get("traceparent")[0]); done(null, {}); } });
  await app.unary({});
  const scope = createScope();
  const mine = app.metadata();
  await runInScope(scope, () => new Promise((resolve) => app.stub.Unary({}, mine, resolve)));
  assert.deepStrictEqual(seen, [undefined, `00-${scope.traceId}-${scope.spanId}-01`]);
  assert.deepStrictEqual(mine.get("traceparent"), []);
  app.close();
});

test("a throwing hook does not break the call", async () => {
  const boom = () => { throw new Error("hook"); };
  const app = await start({}, { skip: boom, tenantResolver: boom, onError: () => {} });
  const { reply } = await app.unary({ name: "n" });
  assert.strictEqual(reply.name, "n");
  assert.strictEqual((await app.event()).handler, "Unary");
  app.close();
});

test("resolvers see the unary request message", async () => {
  const app = await start({}, { attributeResolver: (info) => ({ who: info.request?.name }) });
  await app.unary({ name: "ana" });
  assert.deepStrictEqual((await app.event()).actor.attributes, { who: "ana" });
  app.close();
});

test("file contents from generated classes and base64 fields are recorded as sizes", async () => {
  const events = [];
  const client = createClient({ serviceName: "g", sender: async (e) => events.push(e) });
  // Shaped like google-protobuf output: toObject() turns bytes into base64.
  class Part {
    constructor(data) { this.data = data; }
    getData() { return this.data.toString("base64"); }
    getData_asU8() { return this.data; }
    toObject() { return { data: this.getData() }; }
  }
  class Upload {
    constructor(data) { this.data = data; this.part = new Part(data); }
    getDoc() { return this.data.toString("base64"); }
    getDoc_asU8() { return this.data; }
    getPart() { return this.part; }
    getPartsList() { return [this.part]; }
    getChunk_asU8() { return this.data; }
    toObject() {
      return { doc: this.getDoc(), part: this.part.toObject(), partsList: [this.part.toObject()],
        chunk: this.data.toString("base64"), file_content: this.data.toString("base64") };
    }
  }
  const interceptor = client.grpcServerInterceptor({ ServerInterceptingCall: class { constructor(call, responder) { this.responder = responder; } } }, "m");
  const { responder } = interceptor({ path: "/a.B/Up", requestStream: true, responseStream: false }, {});
  let listener;
  responder.start((value) => { listener = value; });
  listener.onReceiveMetadata({ get: () => [], getMap: () => ({}) }, () => {});
  listener.onReceiveMessage(new Upload(Buffer.from("secret file")), () => {});
  responder.sendStatus({ code: 0 }, () => {});
  await until(() => events.length === 1);
  assert.deepStrictEqual(events[0].request_params.body, {
    doc: "<11 bytes>", part: { data: "<11 bytes>" }, partsList: [{ data: "<11 bytes>" }],
    chunk: "<11 bytes>", file_content: "<11 bytes>",
  });
  assert.strictEqual(events[0].request_params.stream.total_bytes, 11);
});
