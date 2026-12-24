const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");
const express = require("express");
const grpc = require("@grpc/grpc-js");
const loader = require("@grpc/proto-loader");
const { createClient } = require("..");
const { listen, until } = require("./helpers");

// JSON tags of the Go structs in accesslog/event.go and source.go.
const GO = {
  event: "service module handler method path route transport request_code status_code duration_ms duration_us request_params response_body actor error trace_id span_id parent_span_id source request_id client request_bytes response_bytes grpc_code timestamp logs logs_dropped",
  actor: "user_id user_email user_uuid user_name code_hospital client_key tenant_hub_id attributes",
  error: "type stack message cause context response",
  source: "environment deployment instance_id region version host attributes",
  client: "ip user_agent",
};

function check(event) {
  for (const [name, fields] of Object.entries(GO)) {
    const object = name === "event" ? event : event[name];
    const unknown = Object.keys(object ?? {}).filter((key) => !fields.split(" ").includes(key));
    assert.deepStrictEqual(unknown, [], name);
  }
  for (const key of ["service", "module", "method", "path", "status_code", "timestamp"]) assert.ok(key in event, key);
}

const open = [];
test.afterEach(() => Promise.all(open.splice(0).map((close) => close())));

test("event uses only Go field names", async () => {
  const events = [];
  const client = createClient({
    serviceName: "s", sender: async (e) => events.push(e), capture: { clientInfo: true },
    source: { environment: "e", deployment: "onpremise", instanceId: "i", region: "r", version: "1", attributes: { a: "b" } },
    actor: { uuidClaims: ["uid"], attributes: { role: { claims: ["role"] } } },
    tenantResolver: () => "t",
  });

  const app = express();
  app.use(express.json());
  app.use(client.middleware());
  app.post("/x/:id", (req, res, next) => {
    req.user = { id: 1, email: "e", uid: "u", name: "n", role: "r" };
    client.setError({ message: "m", context: { k: 1 } });
    next(new Error("boom"));
  });
  app.use(client.errorHandler());
  app.use((err, req, res, next) => res.status(500).json({}));
  const web = await listen(app);
  open.push(web.close);
  await fetch(`${web.url}/x/1?a=1`, { method: "POST", headers: { "content-type": "application/json", "x-request-id": "r", traceparent: `00-${"a".repeat(32)}-${"b".repeat(16)}-01` }, body: '{"a":1}' });

  const { Echo } = grpc.loadPackageDefinition(loader.loadSync(path.join(__dirname, "fixtures", "test.proto"), { keepCase: true })).test;
  const server = new grpc.Server({ interceptors: [client.grpcServerInterceptor(grpc, "echo")] });
  open.push(() => server.forceShutdown());
  server.addService(Echo.service, { Unary: (call, done) => done(null, {}), ServerStream() {}, ClientStream() {}, Bidi() {} });
  const port = await new Promise((resolve) => server.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(), (_, p) => resolve(p)));
  const stub = new Echo(`127.0.0.1:${port}`, grpc.credentials.createInsecure());
  open.push(() => stub.close());
  await new Promise((resolve) => stub.Unary({ request_code: "C" }, resolve));

  await until(() => events.length === 2);
  events.forEach(check);
  assert.deepStrictEqual(Object.keys(events[0].source).sort(), GO.source.split(" ").sort());
});
