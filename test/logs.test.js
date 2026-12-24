const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");
const express = require("express");
const winston = require("winston");
const grpc = require("@grpc/grpc-js");
const loader = require("@grpc/proto-loader");
const { createClient } = require("..");
const { listen, until, sleep } = require("./helpers");

const open = [];
test.afterEach(() => Promise.all(open.splice(0).map((close) => close())));

function makeLogger(options = {}) {
  const sink = new winston.transports.Console({ silent: true });
  return winston.createLogger({ level: "info", transports: [sink], ...options });
}

async function start(handler, { logger = makeLogger(), config = {} } = {}) {
  const events = [];
  const client = createClient({ serviceName: "s", sender: async (e) => events.push(e), ...config });
  client.captureLogger(logger);
  const app = express();
  app.use(express.json());
  app.use(client.middleware());
  app.all("/x/:id", (req, res) => handler(req, res, { logger, client }));
  const server = await listen(app);
  open.push(server.close);
  const call = (id = 1) => fetch(`${server.url}/x/${id}`);
  const event = async () => { await until(() => events.length > 0); return events.shift(); };
  const run = async () => { await call(); return event(); };
  return { events, client, logger, call, event, run };
}

// Logs whatever `write` does, then answers.
const logging = (write, options) => start((req, res, tools) => { write(tools.logger, tools.client); res.json({}); }, options);

test("records winston lines in order", async () => {
  const app = await logging((logger) => {
    logger.info("one", { table: "users" });
    logger.warn("two");
    logger.error("three");
  });
  const { logs } = await app.run();
  assert.deepStrictEqual(logs.map((l) => [l.level, l.message]), [["info", "one"], ["warn", "two"], ["error", "three"]]);
  assert.deepStrictEqual(logs[0].meta, { table: "users" });
  assert.ok(!("meta" in logs[1]));
  assert.ok(!Number.isNaN(Date.parse(logs[0].time)));
});

test("follows the logger level", async () => {
  const app = await logging((logger) => { logger.info("no"); logger.warn("yes"); }, { logger: makeLogger({ level: "warn" }) });
  assert.deepStrictEqual((await app.run()).logs.map((l) => l.message), ["yes"]);
});

test("concurrent requests keep their own lines", async () => {
  class Slow extends winston.Transport {
    log(info, done) { setTimeout(done, 20); }
  }
  const logger = makeLogger({ transports: [new Slow()] });
  const app = await start(async (req, res) => {
    logger.info(`a ${req.params.id}`);
    await sleep(5);
    logger.info(`b ${req.params.id}`);
    await sleep(5);
    logger.info(`c ${req.params.id}`);
    res.json({});
  }, { logger });
  await Promise.all(Array.from({ length: 20 }, (_, i) => app.call(i)));
  await until(() => app.events.length === 20, 5000);
  for (const event of app.events) {
    const id = event.path.split("/").pop();
    assert.deepStrictEqual(event.logs.map((l) => l.message), [`a ${id}`, `b ${id}`, `c ${id}`]);
  }
});

test("drops the oldest over the line limit", async () => {
  const app = await logging((logger) => { for (let i = 1; i <= 105; i++) logger.info(`n${i}`); });
  const e = await app.run();
  assert.strictEqual(e.logs.length, 100);
  assert.strictEqual(e.logs[0].message, "n6");
  assert.strictEqual(e.logs_dropped, 5);
});

test("drops the oldest over the byte limit", async () => {
  const app = await logging((logger) => { for (let i = 1; i <= 20; i++) logger.info(`${i} ${"x".repeat(3000)}`); });
  const e = await app.run();
  assert.ok(Buffer.byteLength(JSON.stringify(e.logs)) <= 32 * 1024);
  assert.ok(e.logs.at(-1).message.startsWith("20 "));
  assert.strictEqual(e.logs.length + e.logs_dropped, 20);
});

test("cuts a long message and large meta", async () => {
  const app = await logging((logger) => logger.info("é".repeat(10_000), { blob: "y".repeat(10_000) }));
  const [line] = (await app.run()).logs;
  assert.ok(Buffer.byteLength(line.message) <= 4096);
  assert.strictEqual(line.meta._truncated, true);
});

const databaseError = () => Object.assign(new Error("duplicate key"), {
  sql: "SELECT-secret1",
  parent: { code: "23505", sql: "INSERT-secret2", parameters: ["secret3"], bind: ["secret4"] },
});

for (const [name, write] of [
  ["as meta", (logger) => logger.error("failed", databaseError())],
  ["alone", (logger) => logger.error(databaseError())],
  ["nested", (logger) => logger.error("failed", { error: databaseError() })],
]) {
  test(`drops statements from a database error passed ${name}`, async () => {
    const app = await logging(write);
    const e = await app.run();
    assert.strictEqual(e.logs.length, 1);
    assert.ok(!/secret\d/.test(JSON.stringify(e)), JSON.stringify(e.logs));
  });
}

test("redacts meta and an object logged as the message", async () => {
  const app = await logging((logger) => {
    logger.info("login", { password: "hunter2" });
    logger.info({ user: "ana", otp: "998877" });
    logger.info("body %j", { token: "t0k3n" });
  });
  const e = await app.run();
  assert.strictEqual(e.logs[0].meta.password, "[REDACTED]");
  assert.ok(e.logs[1].message.includes("ana"));
  assert.ok(!/hunter2|998877|t0k3n/.test(JSON.stringify(e)), JSON.stringify(e.logs));
});

test("formats splat arguments", async () => {
  const app = await logging((logger) => logger.info("user %s", 7), { logger: makeLogger({ format: winston.format.splat() }) });
  assert.strictEqual((await app.run()).logs[0].message, "user 7");
});

test("records child logger lines once", async () => {
  const app = await logging((logger, client) => {
    client.captureLogger(logger);
    logger.child({ part: "a" }).info("from child");
    logger.info("from root");
  });
  const { logs } = await app.run();
  assert.deepStrictEqual(logs.map((l) => l.message), ["from child", "from root"]);
  assert.strictEqual(logs[0].meta.part, "a");
});

test("survives odd meta", async () => {
  const app = await logging((logger) => {
    const loop = {};
    loop.self = loop;
    logger.info("odd", { loop, big: 1n });
  });
  const response = await app.call();
  assert.strictEqual(response.status, 200);
  assert.strictEqual((await app.event()).logs[0].message, "odd");
});

test("ignores lines after the response", async () => {
  let later;
  const app = await start((req, res, { logger }) => {
    logger.info("before");
    res.json({});
    later = sleep(30).then(() => logger.info("after"));
  });
  const e = await app.run();
  await later;
  assert.deepStrictEqual(e.logs.map((l) => l.message), ["before"]);
});

test("records lines from log() and does nothing outside a request", async () => {
  const app = await logging((logger, client) => client.log("warn", "manual", { a: 1 }));
  app.client.log("info", "boot");
  app.logger.info("boot");
  const e = await app.run();
  assert.deepStrictEqual(e.logs.map((l) => [l.level, l.message, l.meta]), [["warn", "manual", { a: 1 }]]);
});

test("omits the fields when nothing is logged", async () => {
  const e = await (await logging(() => {})).run();
  assert.ok(!("logs" in e) && !("logs_dropped" in e));
});

test("works for gRPC", async () => {
  const events = [];
  const client = createClient({ serviceName: "s", sender: async (e) => events.push(e) });
  const logger = makeLogger();
  client.captureLogger(logger);
  const { Echo } = grpc.loadPackageDefinition(loader.loadSync(path.join(__dirname, "fixtures", "test.proto"), { keepCase: true })).test;
  const server = new grpc.Server({ interceptors: [client.grpcServerInterceptor(grpc, "echo")] });
  open.push(() => server.forceShutdown());
  server.addService(Echo.service, {
    Unary: (call, done) => { logger.info("in grpc"); done(null, {}); },
    ServerStream() {}, ClientStream() {}, Bidi() {},
  });
  const port = await new Promise((resolve) => server.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(), (_, p) => resolve(p)));
  const stub = new Echo(`127.0.0.1:${port}`, grpc.credentials.createInsecure());
  open.push(() => stub.close());
  await new Promise((resolve) => stub.Unary({}, resolve));
  await until(() => events.length === 1);
  assert.deepStrictEqual(events[0].logs.map((l) => l.message), ["in grpc"]);
});

const hrisLogger = () => makeLogger({ format: winston.format.combine(winston.format.errors({ stack: true }), winston.format.splat()) });
const captured = async (write) => (await (await logging(write, { logger: hrisLogger() })).run()).logs;

for (const [name, write] of [
  ["before meta", (logger) => logger.error(new Error("boom"), { id: 1 })],
  ["as the message field", (logger) => logger.error({ message: new Error("boom") })],
  ["through %s", (logger) => logger.error("failed %s", new Error("boom"))],
  ["to log() as the message", (_, client) => client.log("error", new Error("boom"))],
  ["to log() as meta", (_, client) => client.log("error", "m", new Error("boom"))],
]) {
  test(`keeps an error's reason when passed ${name}`, async () => {
    assert.ok(JSON.stringify(await captured(write)).includes("boom"));
  });
}

test("keeps extra strings the logger was given", async () => {
  const [line] = await captured((logger) => logger.error("connect failed", "timeout after 5s"));
  assert.strictEqual(line.message, "connect failed timeout after 5s");
});

test("meta is always an object", async () => {
  const logs = await captured((_, client) => {
    for (const meta of [[1, 2], new Date(0), Buffer.from("abc"), "text"]) client.log("info", "m", meta);
  });
  assert.strictEqual(logs.length, 4);
  for (const line of logs) assert.ok(line.meta && typeof line.meta === "object" && !Array.isArray(line.meta), JSON.stringify(line));
});

const axiosError = () => Object.assign(new Error("Request failed with status code 401"), {
  isAxiosError: true,
  config: { method: "post", url: "https://sso.test/token?key=secret1", data: "client_secret=secret2", headers: { a: "secret3" } },
  request: { _header: "POST /token\r\nAuthorization: Bearer secret4" },
  response: { status: 401, data: { error: "invalid_client" }, config: { data: "secret5" }, request: { _header: "secret6" } },
  toJSON() { return { message: this.message, stack: this.stack, config: this.config }; }, // as axios defines it
});

for (const [name, write] of [
  ["as meta", (logger) => logger.error("oauth failed", axiosError())],
  ["nested", (logger) => logger.error("oauth failed", { error: axiosError() })],
]) {
  test(`keeps only the summary of an HTTP client error passed ${name}`, async () => {
    const out = JSON.stringify(await captured(write));
    assert.ok(!/secret\d/.test(out), out);
    for (const kept of ["sso.test/token", "post", "401", "invalid_client"]) assert.ok(out.includes(kept), out);
  });
}

test("cuts query strings from paths and URLs", async () => {
  const [line] = await captured((logger) => logger.error("Request failed", { path: "/reset?token=secret1", originalUrl: "/a?b=secret2", url: "http://h/x?c=secret3" }));
  assert.deepStrictEqual(line.meta, { path: "/reset", originalUrl: "/a", url: "http://h/x" });
});

test("keeps the stack of a database error with a huge statement", async () => {
  const [line] = await captured((logger) => logger.error("bulk failed", Object.assign(new Error("duplicate key"), { sql: "x".repeat(100_000), parent: { code: "23505", sql: "y".repeat(100_000) } })));
  assert.ok(line.meta.stack.includes("duplicate key"), JSON.stringify(line.meta).slice(0, 200));
});
