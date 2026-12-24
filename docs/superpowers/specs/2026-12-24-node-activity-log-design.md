# Design: Node.js activity log client

Date: 2026-12-24. Status: waiting for approval.

## Intent

Node services send the same activity events as Go services that use `pkg-nuha-log`, so they appear together in the log hub. HRIS is the first user. The HRIS team does the integration; this project does not change HRIS code.

## Goals

- An Express app gets activity logging with one `app.use` line and a configuration object.
- Events have the same JSON fields as the Go library (`accesslog/event.go`, v0.4.5), so ingestion, storage and UI need no change.
- An HRIS developer can integrate it from the README and `docs/HRIS.md` alone.

## Non-goals (v0.1.0)

NestJS adapter, scheduled jobs and sockets, automatic capture from a logger (winston or other), a queue on disk.

## Anti-goals

The release has failed if it can delay, change or break a response; if it logs a password, token, OTP or PIN from a structured field; or if the pipeline needs a change to accept its events.

## Constraints

- CommonJS JavaScript with a hand-written `index.d.ts`. No build step.
- No runtime dependencies. Node 18 or later (uses the built-in `fetch`). Express 4 and 5.
- `@grpc/grpc-js` is not a runtime dependency: the gRPC helpers take the app's own copy. Incoming gRPC needs 1.10 or later (server interceptors).
- The repository is public: no internal addresses, secrets or security notes about consumer apps.

## Approaches

**Where it lives**
| Option | Trade-off |
|---|---|
| Separate repository (**chosen**) | Simple Git install, own versions. An event field change touches two repositories. |
| Folder in the Go repository | One change for both, but needs a root `package.json` and shares Go tags. |
| Folder published to npm | No GitHub access needed at build, but needs an npm account and a publish step. |

**How it attaches**
| Option | Trade-off |
|---|---|
| One global middleware that observes the response (**chosen**) | Works with chains such as auth, controller, encode. One line to add. |
| A wrapper on each route | Explicit, but there is no single handler to wrap and HRIS has about 1,100 routes. |
| Gateway logging only | No Node code, but no detail from inside the app. |

## Public interface

```js
const { createClient } = require("pkg-nuha-log-js");

const accessLog = createClient({
  serviceName: "hris",
  ingestionUrl: process.env.HUB_INGESTION_URL,
  apiKey: process.env.INGEST_API_KEY,
  source: { environment: process.env.APP_ENV, deployment: "onpremise", instanceId: process.env.INSTANCE_ID },
});

app.use(accessLog.middleware());    // after body parsers, before the routers
app.use(accessLog.errorHandler());  // after the routers, before other error handlers
process.on("SIGTERM", () => accessLog.shutdown(5000));
```

| Call | Purpose |
|---|---|
| `middleware({ module })` | `module` is a string or `(req) => string`. Default: first path segment, or `root`. |
| `errorHandler()` | Records an error passed to `next(err)`, then passes it on. |
| `setError(res, { message, cause, context })` | Adds detail to the current request's event. |
| `traceHeaders()` | Returns `{ traceparent }` for an outgoing HTTP call. |
| `grpcServerInterceptor(grpc, module)` | Logs incoming unary and streaming calls: `new grpc.Server({ interceptors: [...] })`. |
| `grpcClientInterceptor(grpc)` | Adds `traceparent` to outgoing gRPC calls. |
| `shutdown(timeoutMs)` | Sends what is queued, then stops. |

## Configuration

Names follow the Go `ClientConfig` in camelCase: `serviceName`, `ingestionUrl`, `apiKey`, `source`, `disabled`, `skip(info)`, `skipMethods(path)`, `redactKeys`, `redactMatch(key)`, `maxResponseBytes`, `capture`, `requestIdHeaders`, `tenantResolver(info)`, `attributeResolver(info)`, `actor`, `sender`, `ingestPath`, `ingestKeyHeader`, `headers`, `queueSize`, `concurrency`, `sendTimeoutMs`, `maxRetries`, `retryBackoffMs`, `onError(err, event)`.

`info` is `{ transport, method, path, route, header(name), req, request }`, as in Go: `req` is the Express request and `request` is a unary gRPC message.

`capture`: `metadata` (true, gRPC), `requestBody` (true), `responseBody` (`true` default, `false`, or `"errors"` for failed requests only), `clientInfo` (false), `maxRequestBytes` (64 KiB), `maxCaptureBytes` (1 MiB), `omitBodyKeys` (top-level request body keys to drop, default none).

`actor`: `priority` (`"jwt"` default, or `"context"`), `disableJwt`, `tokenHeaders` (`["authorization"]`), `cookieNames` (`["nuha_session", "session"]`), `claimsParser(token)`, `user(req)` (the object auth middleware stored, default `req.user`), `userIdClaims`, `emailClaims`, `nameClaims`, `uuidClaims`, `tenantClaims`, `tenantHeaders`, `attributes` (`{ name: { claims: [], headers: [] } }`). Defaults for the claim and header lists are those of the Go library. An empty list turns a lookup off.

## Behaviour

**Event.** `method`, `path` (without query), `route` (`req.baseUrl + req.route.path`, empty when no route matched), `handler` (`"METHOD /route"`, or `"METHOD path"` without a route, since controllers are anonymous), `module`, `transport: "http"`, `status_code` (the HTTP status as sent), `duration_ms`, or `duration_us` under 1 ms, `request_id`, `request_bytes`, `response_bytes`, `timestamp` (UTC with milliseconds), and the fields below. Empty fields are omitted.

**When values are read.** The middleware wraps `res.write` and `res.end`. Route, path parameters, body and user are read when `res.end` is called, so login middleware and upload parsers have already run. A request that never gets a response is not logged.

**Request.** `request_params` holds `query`, `path_params`, `body`, and `files` (`field`, `name`, `size`, `mime_type`; never contents).

**Response.** Only JSON and text bodies are recorded. Binary and compressed bodies are omitted, and `text/event-stream` requests are not logged. A body over `maxCaptureBytes` is omitted; one over `maxResponseBytes` becomes `{ "_truncated": true, "_raw": "..." }`.

**Redaction.** The built-in key list of the Go library, matched ignoring case, `-` and `_`, plus `redactKeys` and `redactMatch`. Applied to query, path parameters, body, response and error context, before size limits. Text that looks like JSON but cannot be parsed is omitted. Free text is not scanned.

**Errors.** When the status is 400 or higher, or an error reached `errorHandler`, the event has `error` instead of `response_body`: `message` and `context` from `setError`; `cause` from `setError` or the error's message; `type` (error class name); `stack` only for errors that reached `errorHandler` with status 500 or higher (8 KiB); `response` (the body sent). The library does not read response bodies to guess a message.

**Actor.** Same merge as Go: token claims and `user(req)` in `priority` order, then tenant headers. A JWT is decoded without verification, for logging only. `user(req)` is used only when it returns a plain object. Order for tenant: `tenantResolver`, claims or user object, headers. `user_id` is set only for whole numbers.

**Trace.** A valid incoming `traceparent` is continued with a new span and its span as parent; otherwise a new trace starts. The current request is kept with `AsyncLocalStorage`. Trace headers work even when `disabled`.

**Delivery.** `POST {ingestionUrl}/api/logs` with `X-Ingest-Key`. Queue of 1000, 4 at a time, 5 s per attempt, 3 retries with delay doubling from 500 ms up to 30 s. Network errors, 408, 429 and 5xx are retried. A full queue drops the new event. Without a URL or sender, events are discarded with one warning.

**Failure safety.** Every hook and every step of building an event is inside `try`. A failure goes to `onError` (default: one console line, sampled when the queue is full) and the response is unaffected.

## HRIS guide (`docs/HRIS.md`)

The HRIS team applies it. It gives this configuration:

```js
actor: {
  priority: "context",
  tokenHeaders: ["token", "authorization"],
  user: (req) => (typeof req.headers.user === "object" ? req.headers.user : undefined),
  attributes: {
    nik: { claims: ["nik_pegawai"] },
    role: { claims: ["kode_role"] },
    company_id: { claims: ["id_perusahaan"] },
    company_type: { claims: ["tipe_perusahaan"] },
    position_id: { claims: ["id_jabatan"] },
    channel: { claims: ["session_channel"] },
  },
},
capture: { responseBody: "errors", omitBodyKeys: ["responses"] },
redactKeys: ["fcm", "device_address", "no_ktp", "nik_ktp", "npwp",
  "no_bpjs_kes", "no_bpjs_tk", "no_rekening", "no_hp", "tanggal_lahir", "gaji_pokok",
  "latitude", "longitude"],
```

It also covers: where the two `app.use` lines go, calling `setError` once from the app's shared error logger, `INSTANCE_ID` per site, install with `npm install github:aprp19/pkg-nuha-log-js#v0.1.0` (the build needs Git and access to GitHub), and a check list. It states that tenant is empty until the gateway forwards a tenant header.

## Incoming gRPC

Same events as the Go interceptors.

| Field | Value |
|---|---|
| `method`, `transport` | `"gRPC"`, `"grpc"` |
| `path`, `route` | Full method name |
| `handler` | Short method name, or `Method/REQUEST_CODE` when the message has a request code |
| `status_code`, `grpc_code` | gRPC status mapped to HTTP as in Go (`grpc_status.go`), and its name such as `NotFound` |
| `request_params` | `body` and `metadata`; streams add `stream` counts (messages, chunks, bytes) |
| `response_body`, `error` | As for HTTP; `cause` is the status message |

- Health and reflection calls are skipped by default. A cancelled call is recorded as 499.
- For streams only the first message in each direction is kept. Binary fields are replaced by their length.
- Messages are recorded as the app's loader produces them; classes with `toObject()` are converted with it, so their field names can differ from Go's proto names.
- `request_bytes` and `response_bytes` are filled only when the message size is known without encoding it again.
- The actor comes from the token in metadata (`tokenHeaders`); `user(req)` applies to HTTP only.
- `setError(detail)` works inside a handler without a response object.

HRIS has no gRPC server today, so this part is proven by tests only, not by HRIS.

## Pipeline: ingestion, consumer, logs, UI

Checked in the `dev` branches on 2026-12-24 by reading code. What is deployed was not checked.

| Component | Today | Needed for HRIS events |
|---|---|---|
| hub-ingestion-service | Forwards any JSON object unchanged, up to 10 MB | Nothing |
| hub-consumer-service | Stores every field used here, including `actor.attributes`, `actor.tenant_hub_id` and `source` | Nothing |
| hub-logs-service | Returns and filters tenant, source and actor attributes; reads `request_params` as free JSON | Nothing required |
| fe-hub-logs | Shows and filters tenant and actor attributes; shows `request_params` as JSON | Nothing required |

Adjustments to decide after the first real HRIS events arrive, as separate work after this package:

- **Error text in the log list.** HRIS puts its message in `meta_data.message` of the response. Without `setError`, the list has no message and only the detail view shows it. hub-logs-service could read it from `error.response` when `error.message` is empty.
- **Anything found by looking at real events** in the list, filters and detail view.

Before the first integration, confirm that the deployed versions include the changes above and that each HRIS site can reach the ingestion service with the ingest key.

Login requests have no user yet. The HRIS guide will show `attributeResolver` copying `nik_pegawai` from the login body, which needs no pipeline change.

## Testing

`node:test`, run against real Express 4 and 5 servers, a real `@grpc/grpc-js` server (development dependency) and a local fake ingestion server: event fields, redaction, limits, errors, actor, trace (including `setError` inside a gRPC handler), retries, queue overflow, shutdown, and that a throwing hook leaves the response unchanged. One saved sample event is compared field by field with the Go event struct. A send to a real hub-ingestion-service is left to the first integration and is not claimed until done.

## Calls made without being asked

- Package name `pkg-nuha-log-js`; first version `v0.1.0`.
- `capture.responseBody: "errors"` and `omitBodyKeys` are additions to what Go offers. The library default stays as in Go; the HRIS configuration narrows it.
- Large integers in bodies (above 2^53) can lose precision, because bodies are parsed to be redacted.

## Left to the builder

File layout, internal names, console message wording.
