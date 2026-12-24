const test = require("node:test");
const assert = require("node:assert");
const zlib = require("node:zlib");
const { createClient } = require("..");
const { createCollector } = require("../lib/http");
const { listen, until, sleep } = require("./helpers");

// A queue drained by a timer created outside any request, so callbacks lose async context.
const pending = [];
setInterval(() => pending.splice(0).forEach((run) => run()), 5).unref();

const open = [];
test.afterEach(() => Promise.all(open.splice(0).map((close) => close())));

async function start(express, routes, config = {}, options) {
  const events = [];
  const client = createClient({ serviceName: "hris", sender: async (e) => events.push(e), ...config });
  const app = express();
  app.use(express.json({ limit: "5mb" }));
  app.use(client.middleware(options));
  routes(app, client, express);
  app.use((req, res) => res.status(404).json({ status: 404 }));
  app.use(client.errorHandler());
  app.use((err, req, res, next) => res.status(500).json({ message: "failed" }));
  const server = await listen(app);
  open.push(server.close);
  const call = (path, init = {}) => fetch(server.url + path, init);
  const post = (path, body, headers = {}) =>
    call(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  const event = async () => { await until(() => events.length > 0); return events.shift(); };
  return { events, client, call, post, event, close: server.close };
}

for (const name of ["express", "express5"]) {
  const express = require(name);
  const run = (title, fn) => test(`${name}: ${title}`, fn);

  run("records a chained route", async () => {
    const app = await start(express, (app, client, express) => {
      const router = express.Router();
      router.post("/approve/:id",
        (req, res, next) => { req.headers.user = { iduser: 1, username: "ana" }; next(); },
        (req, res, next) => { req.body.responses = { data: 1 }; next(); },
        (req, res) => res.status(200).json(req.body.responses));
      app.use("/cuti", router);
    }, { actor: { user: (req) => req.headers.user }, capture: { omitBodyKeys: ["responses"] } });
    const response = await app.post("/cuti/approve/7?page=2", { note: "n", password: "p" });
    assert.deepStrictEqual(await response.json(), { data: 1 });
    const e = await app.event();
    assert.deepStrictEqual(
      [e.method, e.path, e.route, e.module, e.handler, e.transport, e.status_code],
      ["POST", "/cuti/approve/7", "/cuti/approve/:id", "cuti", "POST /cuti/approve/:id", "http", 200]);
    assert.deepStrictEqual(e.request_params, { query: { page: "2" }, path_params: { id: "7" }, body: { note: "n", password: "[REDACTED]" } });
    assert.deepStrictEqual(e.response_body, { data: 1 });
    assert.deepStrictEqual(e.actor, { user_id: 1, user_name: "ana" });
    assert.ok(e.request_bytes > 0 && e.response_bytes > 0);
    await app.close();
  });

  run("records setError detail", async () => {
    const app = await start(express, (app, client) => {
      app.get("/a", (req, res) => {
        client.setError({ message: "could not save", cause: new Error("disk"), context: { nik: "1", token: "t" } });
        res.status(500).json({ meta_data: { status: 500 } });
      });
    });
    await app.call("/a");
    const e = await app.event();
    assert.deepStrictEqual(e.error, { message: "could not save", cause: "disk", context: { nik: "1", token: "[REDACTED]" }, response: { meta_data: { status: 500 } } });
    assert.ok(!("response_body" in e));
    await app.close();
  });

  run("records a thrown error and leaves the response alone", async () => {
    const app = await start(express, (app) => {
      app.get("/boom", (req, res, next) => next(new TypeError("boom")));
    });
    const response = await app.call("/boom");
    assert.deepStrictEqual([response.status, await response.json()], [500, { message: "failed" }]);
    const e = await app.event();
    assert.deepStrictEqual([e.error.type, e.error.cause, e.handler], ["TypeError", "boom", "GET /boom"]);
    assert.match(e.error.stack, /TypeError: boom/);
    await app.close();
  });

  run("responseBody can be limited to errors or turned off", async () => {
    for (const [mode, onError] of [["errors", { status: 404 }], [false, undefined]]) {
      const app = await start(express, (app) => app.get("/ok", (req, res) => res.json({ d: 1 })), { capture: { responseBody: mode } });
      await app.call("/ok");
      assert.ok(!("response_body" in await app.event()));
      await app.call("/missing");
      assert.deepStrictEqual((await app.event()).error?.response, onError);
      await app.close();
    }
  });

  run("omits binary and compressed bodies and skips event streams", async () => {
    const app = await start(express, (app) => {
      app.get("/bin", (req, res) => res.type("application/pdf").send(Buffer.from([1, 2, 3])));
      app.get("/gz", (req, res) => {
        res.set({ "content-type": "application/json", "content-encoding": "gzip" }).end(zlib.gzipSync('{"a":1}'));
      });
      app.get("/sse", (req, res) => { res.type("text/event-stream"); res.write("data: 1\n\n"); res.end(); });
      app.get("/text", (req, res) => res.type("text/plain").send("plain"));
    });
    for (const path of ["/bin", "/gz"]) {
      await (await app.call(path)).arrayBuffer();
      assert.ok(!("response_body" in await app.event()), path);
    }
    await (await app.call("/sse")).text();
    await app.call("/text");
    const e = await app.event();
    assert.deepStrictEqual([e.path, e.response_body], ["/text", "plain"]);
    await app.close();
  });

  run("counts a large streamed download without keeping it", async () => {
    const app = await start(express, (app) => {
      app.get("/big", (req, res) => {
        res.type("text/plain");
        const chunk = Buffer.alloc(1 << 20, "a");
        let left = 20;
        const write = () => {
          while (left > 0) {
            left--;
            if (!res.write(chunk)) return res.once("drain", write);
          }
          res.end();
        };
        write();
      });
    });
    assert.strictEqual((await (await app.call("/big")).arrayBuffer()).byteLength, 20 << 20);
    const e = await app.event();
    assert.strictEqual(e.response_bytes, 20 << 20);
    assert.strictEqual(e.response_body._truncated, true);
    await app.close();
  });

  run("an upload that loses async context still works with res", async () => {
    let headers;
    const app = await start(express, (app, client) => {
      app.post("/up",
        (req, res, next) => pending.push(() => {
          req.files = { doc: { name: "a.pdf", size: 3, mimetype: "application/pdf", data: Buffer.from("abc") } };
          next();
        }),
        (req, res) => {
          headers = client.traceHeaders(res);
          client.setError(res, { message: "rejected" });
          res.status(400).json({});
        });
    });
    await app.post("/up", {});
    const e = await app.event();
    assert.strictEqual(headers.traceparent, `00-${e.trace_id}-${e.span_id}-01`);
    assert.strictEqual(e.error.message, "rejected");
    assert.deepStrictEqual(e.request_params.files, [{ field: "doc", name: "a.pdf", size: 3, mime_type: "application/pdf" }]);
    await app.close();
  });

  run("a body with a cycle and a BigInt changes nothing for the caller", async () => {
    const app = await start(express, (app) => {
      app.post("/c", (req, res) => {
        req.body.self = req.body;
        req.body.big = 10n;
        res.json({ ok: true });
      });
    });
    assert.deepStrictEqual(await (await app.post("/c", { a: 1 })).json(), { ok: true });
    assert.deepStrictEqual((await app.event()).request_params.body, { a: 1, self: "[UNSERIALIZABLE]", big: "10" });
    await app.close();
  });

  run("omits a request body over the capture limit", async () => {
    const app = await start(express, (app) => app.post("/big", (req, res) => res.json({})), { capture: { maxCaptureBytes: 100, maxRequestBytes: 100 }, maxResponseBytes: 100 });
    await app.post("/big", { note: "x".repeat(500) });
    assert.deepStrictEqual((await app.event()).request_params.body, { _truncated: true, _omitted: "body exceeds capture limit" });
    await app.close();
  });

  run("request id, client info, incoming trace and module option", async () => {
    const app = await start(express, (app) => app.get("/x", (req, res) => res.json({})), { capture: { clientInfo: true } }, { module: (req) => `m${req.method}` });
    await app.call("/x", { headers: { "x-request-id": "r1", "user-agent": "ua", traceparent: `00-${"a".repeat(32)}-${"b".repeat(16)}-01` } });
    const e = await app.event();
    assert.deepStrictEqual([e.request_id, e.client.user_agent, e.module, e.trace_id, e.parent_span_id], ["r1", "ua", "mGET", "a".repeat(32), "b".repeat(16)]);
    assert.ok(e.client.ip);
    await app.close();
  });

  run("skip and disabled record nothing; disabled keeps tracing", async () => {
    let headers;
    const routes = (app, client) => app.get("/x", (req, res) => { headers = client.traceHeaders(); res.json({}); });
    const skipped = await start(express, routes, { skip: (info) => info.path === "/x" });
    const disabled = await start(express, routes, { disabled: true });
    await skipped.call("/x");
    await disabled.call("/x");
    await sleep(30);
    assert.deepStrictEqual([skipped.events, disabled.events], [[], []]);
    assert.ok(headers.traceparent);
    await skipped.close();
    await disabled.close();
  });

  run("records one event when end is called twice, and survives throwing hooks", async () => {
    const errors = [];
    const boom = () => { throw new Error("hook"); };
    const app = await start(express, (app) => app.get("/x", (req, res) => { res.end("a"); res.end(); }),
      { actor: { user: boom }, tenantResolver: boom, onError: (e) => errors.push(e.message) }, { module: boom });
    assert.strictEqual(await (await app.call("/x")).text(), "a");
    const e = await app.event();
    await sleep(30);
    assert.deepStrictEqual([e.module, app.events.length], ["x", 0]);
    assert.ok(errors.length >= 2);
    await app.close();
  });
}

test("the collector never holds more than its limit", () => {
  const collector = createCollector(1024);
  for (let i = 0; i < 100; i++) collector.add(Buffer.alloc(100));
  assert.deepStrictEqual([collector.bytes, collector.over, collector.retained], [10000, true, 0]);
});

for (const name of ["express", "express5"]) {
  const express = require(name);

  test(name + ": next(err) in a mounted router keeps the full route and params", async () => {
    const app = await start(express, (app, client, express) => {
      const users = express.Router();
      const orgs = express.Router({ mergeParams: true });
      users.get("/:id", (req, res, next) => next(new Error("x")));
      orgs.get("/", (req, res, next) => next(new Error("y")));
      app.use("/users", users);
      app.use("/orgs/:org", orgs);
      app.get("/root/:id", (req, res, next) => next(new Error("z")));
    });
    for (const [path, route, params] of [["/users/42", "/users/:id", { id: "42" }], ["/orgs/7", "/orgs/7/", { org: "7" }], ["/root/9", "/root/:id", { id: "9" }]]) {
      await app.call(path);
      const e = await app.event();
      assert.deepStrictEqual([e.route, e.request_params.path_params], [route, params]);
    }
    await app.close();
  });

  test(name + ": the response is finished before the event is built", async () => {
    const ended = [];
    const app = await start(express, (app) => app.get("/x", (req, res) => res.json({})),
      { attributeResolver: (info) => { ended.push(info.req.res.writableEnded); } });
    await app.call("/x");
    await app.event();
    assert.deepStrictEqual(ended, [true]);
    await app.close();
  });

  test(name + ": a chunked body over the capture limit is omitted", async () => {
    const app = await start(express, (app) => app.post("/big", (req, res) => res.json({})), { capture: { maxCaptureBytes: 1000, maxRequestBytes: 1000 }, maxResponseBytes: 1000 });
    const body = new ReadableStream({ start(c) { c.enqueue(Buffer.from(JSON.stringify({ note: "x".repeat(5000) }))); c.close(); } });
    await app.call("/big", { method: "POST", headers: { "content-type": "application/json" }, body, duplex: "half" });
    assert.deepStrictEqual((await app.event()).request_params.body, { _truncated: true, _omitted: "body exceeds capture limit" });
    await app.close();
  });

  test(name + ": hooks that reject do not raise an unhandled rejection", async () => {
    const seen = [];
    const listener = (reason) => seen.push(reason);
    process.on("unhandledRejection", listener);
    const reject = async () => { throw new Error("async hook"); };
    const app = await start(express, (app) => app.get("/x", (req, res) => res.json({})), {
      skip: reject, tenantResolver: reject, attributeResolver: reject, redactMatch: reject,
      actor: { user: reject, claimsParser: reject }, onError: reject,
    }, { module: reject });
    await app.call("/x", { headers: { authorization: "Bearer a.b.c" } });
    const e = await app.event();
    await sleep(30);
    process.off("unhandledRejection", listener);
    assert.deepStrictEqual([seen.length, e.module, e.actor], [0, "x", undefined]);
    await app.close();
  });

  test(name + ": a thrown error with an object message is not turned into text", async () => {
    const app = await start(express, (app) => app.get("/x", (req, res, next) => {
      const error = new Error();
      error.message = { password: "p" };
      next(error);
    }));
    await app.call("/x");
    assert.strictEqual((await app.event()).error.cause, undefined);
    await app.close();
  });
}

for (const name of ["express", "express5"]) {
  const express = require(name);

  test(name + ": a compression middleware registered first does not lose the body", async () => {
    const events = [];
    const client = createClient({ serviceName: "s", sender: async (e) => events.push(e) });
    const app = express();
    // Like the compression package: marks the response and changes the bytes on their way out.
    app.use((req, res, next) => {
      const { write, end } = res;
      const pack = (chunk) => {
        if (!res.headersSent) res.setHeader("content-encoding", "gzip");
        return chunk && zlib.gzipSync(chunk);
      };
      res.write = (chunk) => write.call(res, pack(chunk));
      res.end = (chunk) => end.call(res, pack(chunk));
      next();
    });
    app.use(client.middleware());
    app.get("/one", (req, res) => res.status(500).json({ message: "no" }));
    app.get("/two", (req, res) => {
      res.type("application/json");
      res.write('{"a":');
      res.end("1}");
    });
    const server = await listen(app);
    open.push(server.close);
    await (await fetch(server.url + "/one")).arrayBuffer();
    await until(() => events.length === 1);
    assert.deepStrictEqual(events[0].error.response, { message: "no" });
    await (await fetch(server.url + "/two")).arrayBuffer().catch(() => {});
    await until(() => events.length === 2);
    assert.deepStrictEqual(events[1].response_body, { a: 1 });
  });
}
