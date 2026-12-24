# Adding activity logging to HRIS

AI agents: read [INTEGRATE.md](INTEGRATE.md) first; this file overrides it where they differ.

For the HRIS team. The app is Express 4; `hris-gateway-service` in front of it already logs requests.

## 1. Install

```sh
npm install github:aprp19/pkg-nuha-log-js#v0.2.0
```

The build needs Git and access to GitHub.

## 2. Environment, per site

| Variable | Value |
|---|---|
| `HUB_INGESTION_URL` | The ingestion service this site can reach |
| `INGEST_API_KEY` | The ingest key |
| `INSTANCE_ID` | A different value for each installation, such as the hospital code |
| `APP_ENV` | `production`, `staging`, ... |

## 3. Create the client

In its own file, for example `config/access-log.js`:

```js
const { createClient } = require("pkg-nuha-log-js");

module.exports = createClient({
  serviceName: "hris",
  ingestionUrl: process.env.HUB_INGESTION_URL,
  apiKey: process.env.INGEST_API_KEY,
  source: { environment: process.env.APP_ENV, deployment: "onpremise", instanceId: process.env.INSTANCE_ID },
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
  // A login request has no user yet, so take the NIK it was sent with.
  attributeResolver: (info) =>
    /login/i.test(info.path) ? { nik: info.req?.body?.nik_pegawai } : undefined,
  capture: { responseBody: "errors", omitBodyKeys: ["responses", "response", "responess", "respones", "resonses"] },
  redactKeys: ["fcm", "device_address", "no_ktp", "nik_ktp", "npwp",
    "no_bpjs_kes", "no_bpjs_tk", "no_rekening", "no_hp", "tanggal_lahir", "gaji_pokok",
    "latitude", "longitude",
    // One-time codes of the SSO and linked-hub routes.
    "code", "manual_code"],
});
```

`omitBodyKeys` drops the result that controllers put on `req.body` before the response is encrypted, under `responses` and its other spellings in the code.

Keys containing `password`, `secret` or `token`, or with `otp` or `pin` as a word, are redacted by the library, which covers `password_new`, `pin_confirmation`, `code_otp` and `token_reset_password`. The `code` entry also hides any other field named `code`.

## 4. Add the middleware

In `app.js`:

```js
const accessLog = require("./config/access-log");

app.use(accessLog.middleware());     // after the body parsers, before the first router
// ... routers ...
app.use(accessLog.errorHandler());   // after the routers, before the existing error handler

```

`app.js` already has `gracefulShutdown`. Send the queued events there, after the server and tenant connections are closed and before `process.exit(0)`:

```js
await accessLog.shutdown(3000);
```

## 5. Error messages

In `config/logger.js`, add at the top:

```js
const accessLog = require("./access-log");
```

Then inside `requestErrorLogger`, next to the existing `logger.error(...)` call:

```js
accessLog.setError(res, {
  message: parsed?.meta_data?.message || parsed?.message || error?.message,
  cause: error,
});
```

This one call covers every failed response that goes through `res.send`.

## 6. Log lines

To show what each request logged with `logger`, add to `config/logger.js`, after `logger` is created:

```js
accessLog.captureLogger(logger);
```

It uses the `require` added in step 5. Put the call here and not in `config/access-log.js`, or the two files require each other.

- Only `logger` calls are recorded, at `LOG_LEVEL` and above. `console.log` is not.
- Keep database and Redis calls in code that logs in the promise or `await` form. Lines logged inside callback-style queries can be lost or land on another request.
- **Message text is not redacted**, and neither is a secret inside a text field under another key. Before rollout, search the `logger` calls for any that print a password, token or OTP, and remove the value.
- Sequelize's `logging: logger.info` setting would store full SQL, with its values. Leave SQL logging off where lines are captured.
- `code` in `redactKeys` also hides database error codes in log lines.

## Known limit: tenant

`actor.tenant_hub_id` stays empty until the gateway forwards a tenant header. Until then, `source.instance_id` tells installations apart.

## Check before rollout

- [ ] An authenticated request shows the user and `actor.attributes.nik`.
- [ ] A login request shows `actor.attributes.nik`.
- [ ] A failed request shows an error message.
- [ ] A request that logs shows its lines in the Logs tab, and only its own, also while other requests run.
- [ ] No password, token or OTP appears in a stored event. Check login, password change and OTP requests.
- [ ] Read a few events from payroll and employee routes, and add any personal field you find to `redactKeys`.
- [ ] Stopping the ingestion service does not slow or break requests.
