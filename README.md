# pkg-nuha-log-js

Activity logging for Express and gRPC services. It sends the same events as the Go library [pkg-nuha-log](https://github.com/aprp19/pkg-nuha-log) to `hub-ingestion-service`.

Node 18 or later. Express 4 or 5. No runtime dependencies.

**Adding this to a service? Follow [docs/INTEGRATE.md](docs/INTEGRATE.md)**, which has a prompt for an AI agent and the steps it takes.

## Install

```sh
npm install github:aprp19/pkg-nuha-log-js#v0.2.0
```

The build machine needs Git and access to GitHub.

## Quick start

```js
const { createClient } = require("pkg-nuha-log-js");

const accessLog = createClient({
  serviceName: "my-service",
  ingestionUrl: process.env.HUB_INGESTION_URL,
  apiKey: process.env.INGEST_API_KEY,
  source: { environment: process.env.APP_ENV, deployment: "onpremise", instanceId: process.env.INSTANCE_ID },
});

app.use(express.json());
app.use(accessLog.middleware());      // after body parsers, before the routers
app.use("/users", usersRouter);
app.use(accessLog.errorHandler());    // after the routers, before other error handlers

process.on("SIGTERM", async () => {
  server.close();
  await accessLog.shutdown(5000);
  process.exit(0);
});
```

If the app uses `compression`, register it before the log, or response bodies are lost.

Without `ingestionUrl`, events are discarded with one warning.

## Adding detail to an event

```js
accessLog.setError(res, { message: "Could not save", cause: err, context: { id } });
```

`setError(detail)` without `res` also works inside a request. Pass `res` after upload parsers and other callback queues, which can lose the request's async context.

For an outgoing HTTP call, `accessLog.traceHeaders(res)` returns `{ traceparent }`.

## Log lines

Shows what the app logged while it handled a request, in the log hub's **Logs** tab for that request.

```js
accessLog.captureLogger(logger);                        // a winston logger
accessLog.log("warn", "cache miss", { key: "users" });  // any other logger
```

Nothing is captured until one of these is called. `captureLogger` records what the logger accepts at its own level, and leaves its output unchanged. Pass the root logger; its child loggers are included. `console.log`, and lines outside a request or after the response, are not recorded.

**Callback-style clients can misplace lines.** A line is tied to the request by Node's async context. Promises and `await` keep it. A callback of a pooled connection, such as `pg`'s `query(sql, callback)`, runs in the context of whatever opened the connection: its lines are lost, or appear on that other request if it is still running. Use the promise form in code that logs.

**Message text is not redacted.** Check your log calls for passwords and one-time codes before turning this on. Fields passed with a line are redacted by key name, so a secret inside a text value under another key is stored. From those fields, `sql`, `parameters`, `bind` and `_header` are removed, an axios error is cut down to its method, URL, status and response data, and query strings are cut from `url`, `baseURL`, `path` and `originalUrl`.

A request keeps at most 100 lines and 32 KiB; the oldest are dropped first and counted. Change this with `logs: { maxLines, maxBytes }`. A message is cut at 4 KiB, and so are a line's fields.

The log hub needs hub-logs-service and hub-consumer-service versions that store log lines; older ones accept the events and discard the lines.

## Configuration

| Name | Default | Meaning |
|---|---|---|
| `serviceName` | required | Name shown in the log hub |
| `ingestionUrl`, `apiKey` | | Where events are sent |
| `source` | | `environment`, `deployment`, `instanceId`, `region`, `version`, `attributes` |
| `disabled` | `false` | Records nothing; trace headers still work |
| `skip(info)` | | `true` leaves a request out |
| `actor` | | Where the user comes from, see below |
| `tenantResolver(info)` | | Returns the tenant ID |
| `attributeResolver(info)` | | Returns extra actor attributes |
| `redactKeys`, `redactMatch(key)` | | More keys to redact |
| `capture.requestBody` | `true` | |
| `capture.responseBody` | `true` | `false`, or `"errors"` for failed requests only |
| `capture.metadata` | `true` | gRPC metadata |
| `capture.clientInfo` | `false` | Caller IP and user agent |
| `capture.omitBodyKeys` | `[]` | Top-level request body keys to drop |
| `maxResponseBytes`, `capture.maxRequestBytes` | 64 KiB | Larger values are cut to a preview |
| `capture.maxCaptureBytes` | 1 MiB | Larger bodies are not kept at all |
| `requestIdHeaders` | `["x-request-id"]` | |
| `queueSize`, `concurrency` | 1000, 4 | |
| `sendTimeoutMs`, `maxRetries`, `retryBackoffMs` | 5000, 3, 500 | |
| `onError(err, event)` | console | |
| `logs.maxLines`, `logs.maxBytes` | 100, 32 KiB | Log lines kept per request |
| `sender`, `ingestPath`, `ingestKeyHeader`, `headers` | | Change how events are sent |

`middleware({ module })` sets the module, as a string or `(req) => string`. The default is the first path segment.

### Actor

The user is read from a JWT (header or cookie) and from `actor.user(req)`, by default `req.user`. The token is decoded **without checking its signature, for logging only**; your auth middleware still has to verify it. `actor.priority: "context"` makes `req.user` win.

```js
actor: {
  priority: "context",
  tokenHeaders: ["token", "authorization"],
  user: (req) => req.user,
  attributes: { role: { claims: ["role"] }, branch: { headers: ["x-branch"] } },
}
```

## gRPC

Needs `@grpc/grpc-js` 1.10 or later, passed in from your app.

```js
const server = new grpc.Server({ interceptors: [accessLog.grpcServerInterceptor(grpc, "users")] });
const client = new UsersService(address, credentials, { interceptors: [accessLog.grpcClientInterceptor(grpc)] });
```

Unary and streaming calls are recorded. Streams keep the first message in each direction and count the rest. Health and reflection calls are skipped.

Hooks must be synchronous: a promise returned by one is ignored.

## Delivery

Events are queued and sent in the background. Network errors, 408, 429 and 5xx are retried. When the queue is full, new events are dropped. The queue is in memory, so call `shutdown` before the process exits.

## What is redacted

Values under keys such as `password`, `token`, `authorization`, `cookie`, `secret`, `api_key`, `otp` and `pin` (and their variants) become `[REDACTED]`, ignoring case, `-` and `_`. Add your own with `redactKeys`.

Any key containing `password`, `passwd`, `secret` or `token`, or having `otp` or `pin` as a word (`code_otp`, `pinConfirmation`), is redacted too.

Redaction goes by key name. Free text, such as an error message that contains a password, is not scanned, and neither are paths. File contents are never recorded.
