# Add pkg-nuha-log-js to a service

- **Developers:** do [Part 1](#part-1--for-the-developer).
- **AI agents:** follow [Part 2](#part-2--for-the-agent) in the repository of the service being integrated.

## Part 1 — for the developer

### Give your agent this prompt

Open your service's repository and paste:

```text
Integrate pkg-nuha-log-js v0.2.0 into this service.
Run `npm install github:aprp19/pkg-nuha-log-js#v0.2.0` (use the package manager
this repository already uses), then read
node_modules/pkg-nuha-log-js/docs/INTEGRATE.md and follow
"Part 2 — for the agent" exactly. Do not commit.
Finish with the report that the file asks for.
```

For HRIS, add: `Then apply node_modules/pkg-nuha-log-js/docs/HRIS.md, which overrides the general settings.`

### What you must do yourself

Before the agent starts, decide, and tell the agent if it asks:

- [ ] **Service name**, for example `billing-service`.
- [ ] **Login method.** Are there public routes, or cookie or API-key logins? If so, a forged token could set the logged user, and the agent must use the safer option.
- [ ] **Sensitive fields** specific to your service, such as national ID numbers or medical data. Passwords, tokens, secrets, cookies, OTPs and PINs are already hidden. Error messages and plain text are never scanned.
- [ ] **Caller IP and user agent.** These are personal data and are off unless you ask for them.
- [ ] **Log lines.** Should each request show what the app logged while handling it? Off unless you ask. Message text is not redacted, so log calls that print a password or one-time code must be fixed first.

Set these values in every environment (`.env`, Docker Compose, PM2, CI). Never commit the key.

| Variable | Example | Notes |
|----------|---------|-------|
| `HUB_INGESTION_URL` | `http://hub-ingestion-service:8080` | Base URL, without `/api/logs`. Empty means logs are discarded |
| `INGEST_API_KEY` | from your secret store | Must match hub-ingestion-service |
| `APP_ENV` | `production` | Often already set |
| `DEPLOYMENT_MODE` | `saas` or `onpremise` | |
| `INSTANCE_ID` | `site-001` | Unique for each installation |
| `APP_VERSION` | `1.4.0` | Usually set by the build |

After the agent finishes:

- [ ] Read the diff, especially where the middleware sits and the shutdown code.
- [ ] Make sure the build can fetch a GitHub dependency (add Git to the build image if it cannot), and that the service can reach `HUB_INGESTION_URL`, including firewalls at on-premise sites.
- [ ] Deploy, call one successful and one failing endpoint, and find both in the logs UI. Check the source section, the user, and that no secret is visible.

## Part 2 — for the agent

You are changing **one service**, not pkg-nuha-log-js. Make the smallest change that follows the service's existing structure, module style (`require` or `import`) and naming.

### Rules

- Do not edit the library or copy its code into the service.
- Do not commit, push, or write real secrets or URLs into tracked files.
- Do not change authentication or business logic.
- Turn on log lines only if the developer asks.
- Do not write your own sender.
- **Stop and ask** if: v0.2.0 cannot be installed; the service uses neither Express 4 or 5 nor `@grpc/grpc-js` (NestJS, Fastify, Koa and plain `http` are not supported); Node is older than 18; or you cannot tell whether routes are authenticated.

### 1. Inspect first

| Look for | Why |
|----------|-----|
| Node version (`engines`, `.nvmrc`, Dockerfile) | Must be 18 or later |
| `express()`, body parsers, `compression`, routers, error handlers | Where the two `app.use` lines go |
| `new grpc.Server`, gRPC client constructors | gRPC interceptors |
| `fetch`, `axios` or other calls to other services | Trace propagation |
| Auth middleware: where it puts the user, which headers carry the token | Actor settings |
| A shared error response helper or error logger | Error messages |
| Config loading and shutdown code | Where to create and close the client |
| An existing activity log setup | Do not add a second one |

### 2. Install

```sh
npm install github:aprp19/pkg-nuha-log-js#v0.2.0
```

### 3. Create one client

In its own module, for example `config/access-log.js`. Add the variables from Part 1 to `.env.example` or its equivalent with empty or sample values.

```js
const { createClient } = require("pkg-nuha-log-js");

module.exports = createClient({
  serviceName: "billing-service",
  ingestionUrl: process.env.HUB_INGESTION_URL,
  apiKey: process.env.INGEST_API_KEY,
  source: {
    environment: process.env.APP_ENV,
    deployment: process.env.DEPLOYMENT_MODE,
    instanceId: process.env.INSTANCE_ID,
    version: process.env.APP_VERSION,
  },
});
```

In an ES module: `import { createClient } from "pkg-nuha-log-js";` and `export default createClient({ ... });`. Load environment variables before this module runs.

### 4. Match the service's authentication

By default the user is read from a JWT in `Authorization: Bearer` or the cookies `nuha_session` and `session`, and from `req.user`. Claims: `userID`, `sub`, `id`, `user_id` or `iduser`; `email`; `name`, `Name` or `username`. The token is decoded without checking its signature, for logging only. Add only the settings that differ.

| Situation | Add to the client |
|-----------|-------------------|
| Public routes, or cookie or API-key login | `actor: { priority: "context" }`, and `disableJwt: true` in it if auth always sets the user |
| Auth puts the user somewhere else | `actor.user: (req) => req.auth` (return a plain object, not a string) |
| Other token header or cookie | `actor.tokenHeaders`, `actor.cookieNames` |
| Other claim names | `actor.userIdClaims`, `actor.emailClaims`, `actor.nameClaims` |
| UUID or string user IDs | `actor.uuidClaims: ["sub"]` |
| Extra facts such as role or branch | `actor.attributes: { role: { claims: ["role"] } }` |
| Tenant in a claim, or derived by code | `actor.tenantClaims`, or `tenantResolver(info)` |
| Tokens must be verified before use | `actor.claimsParser(token)`, synchronous |
| Service-specific sensitive fields | `redactKeys: ["nik"]` |
| Health or metrics routes | `skip: (info) => info.path === "/health"` |
| Developer asked for caller IP | `capture: { clientInfo: true }` |
| Only failed responses should keep their body | `capture: { responseBody: "errors" }` |
| On-premise site sending to a central service | `maxRetries: 8` |

Hooks (`skip`, `tenantResolver`, `attributeResolver`, `actor.user`, `claimsParser`) must be synchronous.

### 5. HTTP (Express)

```js
const accessLog = require("./config/access-log");

app.use(compression());             // if the service uses it: before the log
app.use(express.json());            // body parsers
app.use(accessLog.middleware());    // before every router
app.use("/invoices", invoiceRouter);
app.use(accessLog.errorHandler());  // after the routers, before other error handlers
app.use(existingErrorHandler);
```

- One `middleware()` for the whole app. Adding it twice records every request twice.
- The user is read when the response is sent, so auth may come after it. Requests rejected by auth are recorded only if the log is registered before that auth.
- With `compression` registered **after** the log, response bodies and error details are lost.
- Upload parsers can stay on their routes. Only file names, sizes and types are recorded.
- The module name is the first path segment. If every route starts with a prefix such as `/api`, pass `accessLog.middleware({ module: (req) => req.originalUrl.split("?")[0].split("/")[2] })`.

### 6. Error messages

A failed response is recorded with the body that was sent. To fill the message column, add one call where the service already handles errors, usually a shared response helper or the final error handler:

```js
accessLog.setError(res, { message: "Could not save invoice", cause: err });
```

- Call it for server failures. Do not add it to every validation branch.
- Never put passwords, tokens or whole request bodies in `message` or `cause`: free text is not redacted. `context` objects are redacted by key name.

### 7. Log lines (only if asked)

For a winston logger, right after it is created:

```js
accessLog.captureLogger(logger);
```

Before turning it on, look for log calls inside callbacks of pooled clients, such as `pg`'s `query(sql, callback)`: their lines can be lost or land on another request. Report them to the developer. Promise and `await` code is safe.

For another logger, call `accessLog.log(level, message, meta)` from its wrapper or hook. Do not convert `console.log` calls. If the logger's module and the client's module would require each other, make the call in the logger's module. Then read the log calls, and report any that put a password, token or one-time code in the message.

### 8. gRPC

Only if the service uses `@grpc/grpc-js` (1.10 or later for incoming calls).

```js
const server = new grpc.Server({
  interceptors: [authInterceptor, accessLog.grpcServerInterceptor(grpc, "invoice")],
});

const client = new OtherService(address, credentials, {
  interceptors: [accessLog.grpcClientInterceptor(grpc)],
});
```

Keep the existing interceptors and options. `authInterceptor` stands for whatever the service already has.

### 9. Outbound HTTP calls

So that both services appear in one trace:

```js
await fetch(url, { headers: { ...headers, ...accessLog.traceHeaders() } });
```

### 10. Flush on shutdown

Events wait in memory. Add this to the existing shutdown code, after the server stops accepting requests and before the process exits:

```js
await accessLog.shutdown(5000);
```

If there is no shutdown code:

```js
process.once("SIGTERM", async () => {
  server.close();
  await accessLog.shutdown(5000);
  process.exit(0);
});
```

If the existing code forces an exit after a timeout, use a shorter value here.

### 11. Verify

Add a test with the service's test runner, or run it with `node --test`. It needs no ingestion service.

```js
const test = require("node:test");
const assert = require("node:assert");
const express = require("express");
const { createClient } = require("pkg-nuha-log-js");

test("the activity log hides secrets", async () => {
  const events = [];
  const client = createClient({ serviceName: "test", sender: async (event) => events.push(event) });
  const app = express();
  app.use(express.json());
  app.use(client.middleware());
  app.post("/x", (req, res) => res.json({ ok: true }));
  const server = app.listen(0);
  try {
    await fetch(`http://127.0.0.1:${server.address().port}/x`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: "hunter2" }),
    });
    await client.shutdown(1000);
  } finally {
    server.close();
  }
  assert.strictEqual(events.length, 1);
  assert.ok(!JSON.stringify(events[0]).includes("hunter2"));
});
```

If the service sets `redactKeys`, give the test client the same list and add one of those fields to the body. For a gRPC-only service, skip this test.

Then run the service's build, lint and tests, start it, and check:

- [ ] Exactly one client is created.
- [ ] The middleware comes after the body parsers and `compression`, and before every router.
- [ ] Every gRPC server has the interceptor.
- [ ] Shutdown waits for the client.
- [ ] No secret or real URL is in the diff.

### 12. Report

End with:

1. Files changed, one line each.
2. Routers and gRPC services covered, and any left out with the reason.
3. Actor settings chosen and why.
4. Results of build and tests, with the output of any failure.
5. What the developer must still do: the unchecked items in Part 1, with this service's variable names and the files where they are set.
6. Anything you could not verify.
