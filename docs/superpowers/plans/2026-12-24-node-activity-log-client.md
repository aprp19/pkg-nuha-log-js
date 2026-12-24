# Node.js Activity Log Client Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Node.js package that records Express and gRPC activity and sends the same events as the Go library `pkg-nuha-log` v0.4.5.

**Architecture:** `createClient` holds configuration and a bounded delivery queue. An HTTP middleware and a gRPC server interceptor each build a draft event, and one shared `publish` step adds actor, tenant and source, redacts, limits and enqueues. A per-request scope (`AsyncLocalStorage`, also attached to `res`) carries trace IDs and error detail.

**Tech Stack:** Node 18+, CommonJS, `node:test`, built-in `fetch`. Dev only: Express 4 and 5, `@grpc/grpc-js`, `@grpc/proto-loader`.

**Spec:** `docs/superpowers/specs/2026-12-24-node-activity-log-design.md`. The Go source it mirrors is `github.com/aprp19/pkg-nuha-log` (locally `../pkg-nuha-log/accesslog`).

## Global Constraints

- CommonJS JavaScript, hand-written `index.d.ts`, no build step.
- No runtime dependencies. Node 18 or later. Express 4 and 5. Incoming gRPC needs `@grpc/grpc-js` 1.10 or later, passed in by the app.
- Package name `pkg-nuha-log-js`, version `0.1.0`.
- Event JSON uses the Go field names (`accesslog/event.go`); empty fields are omitted. Configuration names are camelCase.
- Logging never delays, changes or breaks a response: every hook and every event-building step is inside `try`.
- The repository is public: no internal addresses, secrets, or security notes about consumer apps.
- Commit after each task. Do not push or tag without the user's yes.

## Review Focus

1. A multipart upload parser can lose the async context: `setError(res, …)` and `traceHeaders(res)` must still work (Task 6).
2. A body with a cycle or a `BigInt`: the response is unchanged and an event is still sent (Task 6).
3. Ingestion down under load: the queue stays bounded and `shutdown` returns within its timeout (Task 2).
4. A client-sent `user` header or a malformed token: no actor taken from it, no crash (Task 4).
5. A large streamed download: memory does not grow with it, `response_bytes` is still right (Task 6).

## File Structure

| File | Responsibility |
|---|---|
| `index.js`, `index.d.ts` | Public entry: `createClient` and types |
| `lib/redact.js` | Sensitive keys |
| `lib/payload.js` | Parsing and size limits |
| `lib/delivery.js` | Queue, retries, HTTP sender |
| `lib/scope.js` | `traceparent` and the per-request scope |
| `lib/actor.js` | Actor extraction |
| `lib/client.js` | Configuration and `publish` |
| `lib/http.js` | Express middleware and error handler |
| `lib/grpc.js` | gRPC server and client interceptors |
| `test/*.test.js`, `test/helpers.js` | Tests; fake ingestion server |

---

### Task 1: Scaffold, redaction and limits

**Files:** Create `package.json`, `.gitignore`, `lib/redact.js`, `lib/payload.js`, `test/payload.test.js`

**Interfaces — Produces:**
- `createRedactor(extraKeys?: string[], match?: (key) => boolean) => { value(v): any }`: returns a redacted copy; `Buffer` becomes `"<N bytes>"`, `BigInt` a string, a cycle `"[UNSERIALIZABLE]"`, objects with `toJSON` are converted first.
- `limit(value, maxBytes): any`, `omitted(reason): {_truncated: true, _omitted: string}`, `parseText(text): any`

- [ ] **Step 1:** `package.json`: `"main": "index.js"`, `"types": "index.d.ts"`, `"files": ["index.js","index.d.ts","lib","docs/HRIS.md"]`, `"engines": {"node": ">=18"}`, `"scripts": {"test": "node --test"}`, devDependencies `express@^4`, `express5@npm:express@^5`, `@grpc/grpc-js@^1.14`, `@grpc/proto-loader@^0.8`. Run `npm install`.
- [ ] **Step 2:** Write the failing tests.

```js
const r = createRedactor(["no_ktp"]);
assert.deepStrictEqual(
  r.value({ "Access-Token": "a", newPassword: "b", noKtp: "c", list: [{ PIN: "1" }], name: "x" }),
  { "Access-Token": "[REDACTED]", newPassword: "[REDACTED]", noKtp: "[REDACTED]", list: [{ PIN: "[REDACTED]" }], name: "x" });
const cyc = {}; cyc.self = cyc;
assert.deepStrictEqual(r.value({ cyc, n: 10n, b: Buffer.alloc(3) }), { cyc: { self: "[UNSERIALIZABLE]" }, n: "10", b: "<3 bytes>" });
assert.deepStrictEqual(limit({ a: "xxxxxxxxxx" }, 8), { _truncated: true, _raw: '{"a":"xx' });
assert.deepStrictEqual(parseText('{"password":'), { _truncated: true, _omitted: "unparseable JSON" });
assert.strictEqual(parseText("plain words"), "plain words");
```

- [ ] **Step 3:** `npm test` — expected: FAIL, module not found.
- [ ] **Step 4:** Implement. Copy the built-in key list from `defaultSensitiveKeys` in the Go `redact.go`; compare keys lower-cased without `-` and `_`.
- [ ] **Step 5:** `npm test` passes. Commit `feat: redaction and size limits`.

### Task 2: Delivery

**Files:** Create `lib/delivery.js`, `test/delivery.test.js`, `test/helpers.js`

**Interfaces — Produces:**
- `createDelivery({ send(event, signal): Promise, queueSize=1000, concurrency=4, sendTimeoutMs=5000, maxRetries=3, retryBackoffMs=500, onError(err, event) }) => { enqueue(event): void, shutdown(timeoutMs): Promise<boolean> }`
- `httpSender({ ingestionUrl, ingestPath="/api/logs", apiKey, ingestKeyHeader="X-Ingest-Key", headers }) => send`; a permanent failure has `err.permanent === true`.
- `test/helpers.js`: `fakeIngest(statuses?) => Promise<{ url, events, requests, close() }>`

- [ ] **Step 1:** Failing tests:
  - `posts JSON with the ingest key`: one event, `x-ingest-key: k`, path `/api/logs`.
  - `retries 500 then succeeds`: statuses `[500, 202]` → 2 requests, `onError` not called.
  - `does not retry 400`: 1 request, `onError` once; `408` and `429` are retried.
  - `drops when the queue is full`: `queueSize: 2`, a `send` that never resolves, 20 enqueues → `onError` gets `accesslog: send queue full, event dropped`, `enqueue` never throws.
  - `shutdown returns within its timeout when ingestion hangs`: `shutdown(100)` resolves `false` in under 500 ms; with a working server it resolves `true` after all events arrived.
  - `a throwing send or onError does not reject`.
- [ ] **Step 2:** `npm test` — FAIL.
- [ ] **Step 3:** Implement. Backoff doubles up to 30 s; during shutdown each queued event gets one attempt; use `AbortController` for the attempt timeout; `unref()` retry timers. Without `onError`, `console.error` once per failure, and only the 1st of every 1000 queue-full drops.
- [ ] **Step 4:** `npm test` passes. Commit `feat: background delivery`.

### Task 3: Trace and request scope

**Files:** Create `lib/scope.js`, `test/scope.test.js`

**Interfaces — Produces:**
- `createScope(incomingTraceparent?) => { traceId, spanId, parentSpanId, message, cause, context: {}, thrown: null }`
- `runInScope(scope, fn)`, `currentScope()`, `traceparent(scope): string`
- `addError(scope, { message, cause, context })`: non-empty values overwrite; `context` merges.

- [ ] **Step 1:** Failing tests: `continues 00-<32hex>-<16hex>-01` (same trace ID, new span, parent = incoming span, lower-cased); `starts a new trace` for `undefined`, `"junk"` and version `01` (32/16 hex, `parentSpanId === ""`); `traceparent` returns `00-T-S-01`; `currentScope` is visible after an `await` inside `runInScope`.
- [ ] **Step 2:** FAIL. **Step 3:** Implement with `crypto.randomBytes` and `AsyncLocalStorage`. **Step 4:** PASS. Commit `feat: trace context and request scope`.

### Task 4: Actor

**Files:** Create `lib/actor.js`, `test/actor.test.js`

**Interfaces — Produces:** `createActorResolver(actorConfig = {}) => resolve({ header(name): string|undefined, user?: any }) => actor`, with keys `user_id, user_email, user_uuid, user_name, tenant_hub_id, attributes` (absent when unknown). Config names and merge rules are in the spec, section Configuration and Behaviour; default claim, cookie and header lists are those of `withDefaults` in the Go `actor_config.go`. Cookies are read from the `cookie` header.

- [ ] **Step 1:** Failing tests:
  - `reads a bearer JWT`: claims `{iduser: "7", username: "a"}` → `{user_id: 7, user_name: "a"}`.
  - `a UUID is not a user id`; `uuidClaims: ["sub"]` puts it in `user_uuid`.
  - `bare token from a custom header`: `tokenHeaders: ["token"]`; a bare value in `authorization` is ignored.
  - `priority`: token name `t`, user name `u` → `t` by default, `u` with `"context"`.
  - `attributes`: claim beats header; header fills a missing one; object values are skipped.
  - `tenant`: claim in `tenantClaims` beats `x-tenant-id` header.
  - `ignores a string user and a malformed token`: `user: "abc"`, token `a.!!.c` → `{}`.
  - `empty list turns a lookup off`: `cookieNames: []`; `disableJwt: true`.
  - `claimsParser` replaces decoding; one that throws yields no token claims.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. A "plain object" is one whose prototype is `Object.prototype` or `null`; a `Sequelize`-style object with `toJSON` is converted first. **Step 4:** PASS. Commit `feat: actor extraction`.

### Task 5: Client core

**Files:** Create `lib/client.js`, `index.js`, `test/client.test.js`

**Interfaces — Consumes:** Tasks 1–4. **Produces:**
- `createClient(config)` returning `{ publish(draft, info, actorInput), setError(resOrDetail, detail?), traceHeaders(res?), shutdown(timeoutMs=5000), options }`. Tasks 6 and 7 add `middleware`, `errorHandler`, `grpcServerInterceptor`, `grpcClientInterceptor`.
- `draft`: event fields except `actor`, `source`; `request_params`, `response_body` and `error` unredacted; `duration: <milliseconds, fractional>`; `scope`.
- `info`: `{ transport, method, path, route, header(name), req, request }`.
- `SCOPE` symbol under which `res[SCOPE]` holds the scope.
- `options`: resolved config with `capture: { metadata: true, requestBody: true, responseBody: true, clientInfo: false, maxRequestBytes: maxResponseBytes, maxCaptureBytes: 1048576, omitBodyKeys: [] }`, `maxResponseBytes: 65536`, `requestIdHeaders: ["x-request-id"]`.

- [ ] **Step 1:** Failing tests, using `sender` to collect events:
  - `publish adds service, trace, source, actor and timestamp`: `timestamp` matches `^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$`; `source: {instanceId: "s1"}` → `source.instance_id === "s1"` and `source.host` set; no `source` config → no `source` key.
  - `duration`: 0.4 → `duration_us: 400`, no `duration_ms`; 12.7 → `duration_ms: 12`.
  - `redacts and limits` query, path params, body, response, error context and error response.
  - `resolvers`: `tenantResolver` wins over the actor; `attributeResolver` replaces same names; both may throw and the event is still sent.
  - `disabled` sends nothing; no URL and no sender warns once and never throws.
  - `setError(detail)` uses the current scope; `traceHeaders()` returns `{}` outside a request.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** PASS. Commit `feat: client core`.

### Task 6: Express

**Files:** Create `lib/http.js`, `test/http.test.js`; modify `lib/client.js`

**Interfaces — Consumes:** Task 5. **Produces:** `client.middleware({ module }?)`, `client.errorHandler()`. Behaviour is in the spec, section Behaviour.

- [ ] **Step 1:** Failing tests, each run for `express` and `express5` with a real server:
  - `records a chained route`: router at `/cuti`, `GET /approve/:id` as auth (sets `req.headers.user`), controller (sets `req.body.responses`, calls `next()`), encode (`res.status(200).json`). Assert `route: "/cuti/approve/:id"`, `module: "cuti"`, `handler: "GET /cuti/approve/:id"`, `path` without query, `request_params.path_params.id`, the response body, the user name, and with `omitBodyKeys: ["responses"]` no `body.responses`.
  - `error from setError`: 500 → `error.message`, `error.cause`, `error.response`, no `response_body`.
  - `thrown error`: `next(new TypeError("boom"))` with `errorHandler()` → `error.type: "TypeError"`, `cause: "boom"`, `stack` set; the app's own error response is unchanged.
  - `responseBody: "errors"` and `false`.
  - `binary, compressed and event-stream`: no body for the first two; no event for the third.
  - `large streamed download`: 20 MiB written in chunks with `maxCaptureBytes: 1048576` → `response_body` omitted marker or absent, `response_bytes === 20971520`, retained chunk bytes ≤ 1 MiB (assert via a counter exported for tests).
  - `upload that loses async context`: a middleware that calls `next` from a callback created outside the request; `setError(res, …)` and `traceHeaders(res)` still work; `req.files` appears as `request_params.files` with `field, name, size, mime_type` and no data.
  - `cycle and BigInt in body`: response identical to the response without logging, event sent.
  - `404`, `skip(info)`, `disabled` (trace headers still work), `res.end` called twice → one event.
  - `request id, clientInfo, incoming traceparent`.
- [ ] **Step 2:** FAIL. **Step 3:** Implement by wrapping `res.write` and `res.end`; read route, params, body and user inside the `end` call, before calling the original. Stop keeping chunks once over `maxCaptureBytes`. Call `next` inside `runInScope`. **Step 4:** PASS. Commit `feat: express middleware`.

### Task 7: gRPC

**Files:** Create `lib/grpc.js`, `test/grpc.test.js`, `test/fixtures/test.proto`; modify `lib/client.js`

**Interfaces — Consumes:** Task 5. **Produces:** `client.grpcServerInterceptor(grpc, module)` and `client.grpcClientInterceptor(grpc)`.

grpc-js API used (check against the installed `server-interceptors.d.ts`): `(methodDescriptor, call) => new grpc.ServerInterceptingCall(call, responder)`; `methodDescriptor.path`, `.requestStream`, `.responseStream`; responder `start(next(listener))`, `sendMessage(message, next)`, `sendStatus(status, next)`; listener `onReceiveMetadata`, `onReceiveMessage`, `onReceiveHalfClose`, `onCancel`. Messages arrive already deserialized. Handlers start from `onReceiveHalfClose` or `onReceiveMetadata`, so call every listener `next` inside `runInScope`.

- [ ] **Step 1:** Failing tests with a real server and client, a service `test.Echo` with unary, server, client and bidi methods:
  - `unary`: `method: "gRPC"`, `transport: "grpc"`, `path: "/test.Echo/Unary"`, `handler: "Unary"`, `status_code: 200`, `grpc_code: "OK"`, `request_params.body` and `.metadata`; `content-type`, `traceparent` absent from metadata; `authorization` redacted.
  - `request code`: `request_code: "CREATE"` → `handler: "Unary/CREATE"`.
  - `errors`: NOT_FOUND → `404`, `"NotFound"`, `error.cause` = details; CANCELLED by the client → `499`, `"Canceled"`, one event.
  - `setError inside a handler` shows in the event, and `traceHeaders()` there carries the incoming trace ID. This is the proof that the scope reaches the handler; if it fails, stop and report.
  - `streams`: each type → first message as body, `stream: {messages_received, messages_sent}`; a `bytes chunk` field adds `chunk_count`, `total_bytes`, and the body shows `"<N bytes>"`.
  - `health method is skipped`; `metadata: false` drops metadata.
  - `client interceptor` adds `traceparent` with the current span; adds nothing outside a request.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. Status mapping is the table in the Go `grpc_status.go`; names are Go's `codes.Code` strings (`CANCELLED` → `"Canceled"`, `NOT_FOUND` → `"NotFound"`, `OK` → `"OK"`). Request code comes from `request_code`, `requestCode` or `getRequestCode()`, unary only. Messages with `toObject()` are converted with it. **Step 4:** PASS. Commit `feat: grpc capture and trace propagation`.

### Task 8: Types, guides and field check

**Files:** Create `index.d.ts`, `README.md`, `docs/HRIS.md`, `test/contract.test.js`

- [ ] **Step 1:** Failing test `event uses only Go field names`: produce one HTTP error event and one gRPC success event with every option on; assert every top-level key is in `service module handler method path route transport request_code status_code duration_ms duration_us request_params response_body actor error trace_id span_id parent_span_id source request_id client request_bytes response_bytes grpc_code timestamp`, and nested `actor`, `error`, `source`, `client` keys match the Go JSON tags in `event.go` and `source.go`.
- [ ] **Step 2:** Run it; it passes only if Tasks 5–7 are right. Fix any mismatch.
- [ ] **Step 3:** `index.d.ts` declaring `createClient(config: ClientConfig): Client` with every name in the spec's Configuration and Public interface sections. Check with `npx -p typescript tsc --noEmit index.d.ts` (no errors).
- [ ] **Step 4:** `README.md`: install, quick start, configuration table, gRPC, delivery and shutdown, what is redacted.
- [ ] **Step 5:** `docs/HRIS.md`: the configuration block from the spec plus `attributeResolver` setting `nik` from `info.req.body.nik_pegawai` on login routes; where the two `app.use` lines go; one `accessLog.setError(res, { message, cause })` call inside the app's shared error logger (`config/logger.js`, `requestErrorLogger`); `INSTANCE_ID` per site; install line `npm install github:aprp19/pkg-nuha-log-js#v0.1.0`; that tenant is empty until the gateway forwards a tenant header; a check list (an authenticated request shows user and `attributes.nik`; a failed one shows a message; no password, token or OTP in the stored event).
- [ ] **Step 6:** `npm test` passes on the installed Node and on Node 18 (`npx -y node@18 --test`). Commit `docs: types, readme and HRIS guide`.
- [ ] **Step 7:** Ask the user before pushing and tagging `v0.1.0`.
