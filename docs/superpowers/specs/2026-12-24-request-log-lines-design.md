# Design: log lines on each request

Date: 2026-12-24. Status: waiting for approval.

## Intent

The HRIS team wants the lines their app logs (info, warn, error) to be visible with the request that wrote them, for every request, successful or not.

## Goals

- Opening a request in the log UI shows the lines logged while it was handled, in order.
- An app turns this on with one call on its logger.
- A log line can never appear on another request.

## Non-goals

Searching message text across requests, `console.log`, lines from scheduled jobs or startup, Go services, lines written after the response was sent.

## Approaches

| Option | Trade-off |
|---|---|
| Lines inside the event (**chosen**) | One new field and two columns. Lines cannot be searched efficiently on their own. |
| Separate log table, one row per line | Searchable, but also needs a table, search API and search screen. Can be added later from the stored lines. |

## The new fields

```json
"logs": [
  { "time": "2026-12-24T03:42:01.388Z", "level": "warn", "message": "role cache miss", "meta": { "kode_role": "R01" } }
],
"logs_dropped": 0
```

Both are omitted when empty. `meta` is optional.

**Limits.** 100 lines and 32 KB per request; a message is cut at 4 KB, and `meta` over 4 KB is replaced by the truncation marker. When over, the oldest lines are dropped and counted in `logs_dropped`, so the lines nearest a failure remain. The limit keeps events well under the queue's default message size of about 1 MB.

## Package (`pkg-nuha-log-js`, v0.2.0)

| Call | Purpose |
|---|---|
| `accessLog.captureLogger(winstonLogger)` | Records each line the logger accepts, at its own level setting |
| `accessLog.log(level, message, meta)` | The same for any other logger |

- Capture is off until the app calls one of these. `logs: { maxLines, maxBytes }` changes the limits.
- A line is taken **at the moment of the log call**, never in a transport or stream stage, which can run later in another request's context. A test with a slow transport proves it.
- Outside a request, or for a skipped or disabled one, the call does nothing.
- It works for HTTP and gRPC requests.
- The logger's own output is unchanged, and a failure in capture never reaches the caller.
- Lines from after a callback that loses the request context (some upload parsers) are not recorded.

**Redaction.** `meta` is redacted by key name, like a body. Keys `sql`, `parameters` and `bind` are dropped from it, since database errors carry the statement with its values. A stack is kept, cut with the rest of `meta`. An Error keeps its message and stack wherever it was passed. An axios error is cut down to method, URL, status and response data, socket headers (`_header`) are dropped, and query strings are cut from `url`, `baseURL`, `path` and `originalUrl` (added after review). **Message text is not scanned**: a line that prints a password or OTP is stored as written. The integration guide tells the team to review their log calls first.

## Pipeline

| Component | Change |
|---|---|
| hub-logs-service | `005_request_logs.sql` (both schema folders): `logs String`, `logs_dropped UInt32`. Selected **only** by the get-by-ID query, not by the list, live or trace queries. `LogEntry` gets `logs` and `logs_dropped`. |
| hub-consumer-service | Reads both fields and inserts them |
| hub-ingestion-service | None: it forwards unchanged |
| fe-hub-logs | A **Logs** tab in the detail panel, which already loads by ID: time, level, message, expandable `meta`, and a note when lines were dropped. No tab when there are none. |
| pkg-nuha-log (Go) | None |

```text
Request | Response | Logs (3) | Actor | Raw
10:42:01.120  info   [login] checking role
10:42:01.388  warn   role cache miss        {"kode_role":"R01"}
10:42:01.402  error  update failed          {"table":"users"}
```

## Rollout

1. hub-logs-service (adds the columns)
2. hub-consumer-service
3. fe-hub-logs
4. Release the package, then HRIS upgrades and calls `captureLogger(logger)`

A consumer that is not upgraded ignores the new fields, so nothing fails if the order slips; the lines are just not stored.

## Testing

Package: concurrent requests keep their own lines, including under a slow transport and with a real winston logger; limits; redaction; a throwing capture leaves logging and the response unaffected. Logs service and consumer: an event with lines is stored and returned by ID, and absent from the list. UI: the tab with and without lines.

## Risks

- **Storage.** Up to 32 KB more per request. HRIS traffic volume has not been measured; check table growth after the first site.
- **Connection pools.** Some libraries run callbacks in the context of the request that created a connection, which could misplace a line. Test with a pooled database query before the first rollout; if it happens, capture stays off.
- **Secrets in message text.** See Redaction.

## Calls made without being asked

- The field is added for Node only, so the Go struct does not have it; the Node `AGENTS.md` rule about adding fields is updated.
- Capture is opt-in, and the limits above.
- Dropping `sql`, `parameters` and `bind`.
