# Request log lines Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show the lines an app logged while handling a request with that request in the log UI.

**Architecture:** The Node package buffers lines in the per-request scope and sends them as `logs` / `logs_dropped` on the event. The consumer stores them, the logs service returns them only by ID, and the UI shows them in a tab.

**Tech Stack:** Node 18+ (CommonJS, `node:test`, winston 3 as a dev dependency), Go (ClickHouse), Next.js/React with zod.

**Spec:** `docs/superpowers/specs/2026-12-24-request-log-lines-design.md` (in `pkg-nuha-log-js`)

## Global Constraints

- All four repositories are siblings in one folder. Branch `feat/request-log-lines` in each; never commit on `main` or `dev`. No push or tag without the user's yes. Follow each repository's `AGENTS.md`.
- Limits: 100 lines and 32 KB per request; message cut at 4 KB; `meta` over 4 KB truncated; oldest lines dropped first and counted.
- Line shape: `{"time": ISO-8601 UTC, "level": string, "message": string, "meta"?: object}`. Event fields `logs` and `logs_dropped`, both omitted when empty or zero.
- Capture is off until the app calls `captureLogger` or `log`. It never changes the logger's output or the response, and never throws.
- No runtime dependencies in the package. Node 18 must pass.
- Deploy order: logs service (adds columns), consumer, UI, package. A consumer deployed before the columns exist fails its inserts.

## Review Focus

Each has a test in the task that owns it.

1. A database error passed to the logger: no `sql`, `parameters` or `bind` at any depth (Task 1).
2. `logger.child()` and `captureLogger` called twice: each line recorded once (Task 1).
3. `logger.info("user %s", id)`: the message is formatted (Task 1).
4. Circular or BigInt `meta`: the line is kept, logging and the response are unaffected (Task 1).
5. A line logged after the response was sent: not added to the queued event (Task 1).

---

### Task 1: Capture in the package

**Files (`pkg-nuha-log-js`):**
- Create: `lib/logs.js`, `test/logs.test.js`
- Modify: `lib/client.js`, `lib/scope.js`, `index.d.ts`, `package.json` (devDependency `winston@^3`), `test/contract.test.js`

**Interfaces:**
- Consumes: `currentScope()` from `lib/scope.js`; `createRedactor(...).value(value, maxBytes)`; `limit(value, maxBytes)` from `lib/payload.js`; `safe(fn)` in `lib/client.js`.
- Produces: `client.captureLogger(logger): void`; `client.log(level, message, meta?): void`; config `logs?: { maxLines?: number, maxBytes?: number }`; event fields `logs`, `logs_dropped`. `createScope` adds `logs: []`, `logBytes: 0`, `logsDropped: 0`.
- `lib/logs.js` exports `createLogCapture({ redact, safe, maxLines = 100, maxBytes = 32 * 1024 })` returning `{ captureLogger, log }`.

- [ ] **Step 1: Write the failing tests** in `test/logs.test.js`. Each runs an Express app with a client whose `sender` collects events, like `test/http.test.js`, and closes its server in `afterEach`.

| Test name | Arrange | Assert |
|---|---|---|
| records winston lines in order | `info`, `warn`, `error` in a handler | levels and messages in order; `time` parses; fields passed appear in `meta` |
| follows the logger level | level `warn`, call `info` and `warn` | one line |
| concurrent requests keep their own lines | real winston logger with a transport that calls back after 20 ms; 20 concurrent requests, each logs its ID across two awaits | every event holds only its own ID |
| drops the oldest over the line limit | 105 lines | 100 lines, first is number 6, `logs_dropped === 5` |
| drops the oldest over the byte limit | 20 lines of 3 KB | serialized `logs` ≤ 32 KB, last line kept, `logs_dropped > 0` |
| cuts a long message and large meta | 10 KB each | message ≤ 4096 bytes; `meta._truncated === true` |
| redacts meta and drops statements | error with `parent: { sql, parameters, bind }`, plus `password` | event JSON holds none of the values; `password` is `[REDACTED]` |
| formats splat arguments | winston with `format.splat()`, `info("user %s", 7)` | message `user 7` |
| records child logger lines once | `captureLogger` twice, then `logger.child({ part: "a" })` | one line per call; `meta.part === "a"` |
| survives odd meta | circular object and `1n` | 200 response; line present |
| ignores lines after the response | log in a `setTimeout` after `res.json` | event has no such line, also after the timer ran |
| does nothing outside a request | `log("info", "boot")` | no throw, no event |
| omits the fields when nothing is logged | plain request | no `logs` or `logs_dropped` key |
| works for gRPC | unary call whose handler logs, using `test/fixtures/test.proto` | event has the line |

- [ ] **Step 2:** `npm install -D winston@^3`, then `node --test --test-timeout=10000 test/logs.test.js`. Expected: FAIL, `captureLogger is not a function`.

- [ ] **Step 3: Implement.**
  - `captureLogger` replaces `logger.write` with a wrapper that records, then calls the original with the same arguments and returns its result. Mark the logger with a symbol so a second call, or a child, returns early.
  - Record inside `write` (synchronous at the call), never in a transport or format.
  - Skip when `logger.silent` or `!logger.isLevelEnabled(info.level)`, or when there is no scope.
  - `message`: `util.format(message, ...info[Symbol.for("splat")])` when the message has `%` tokens, else its text. `meta`: every other own string key of `info`, not mutating `info`.
  - Order for `meta`: `redact`, then remove `sql`, `parameters`, `bind` at any depth, then `limit(meta, 4096)`; omit if empty.
  - In `build`, copy `scope.logs` (`slice`), and send `logs_dropped` as `scope.logsDropped || undefined`.

- [ ] **Step 4:** Add `logs` and `logs_dropped` to the field list in `test/contract.test.js`, then `npm test`, `npx -y node@18 --test`, `npx -p typescript tsc --noEmit --strict index.d.ts`. Expected: all pass.

- [ ] **Step 5:** Commit: `feat: record a request's log lines`.

### Task 2: Store and return lines (logs service)

**Files (`hub-logs-service`):**
- Create: `internal/schema/clickhouse/005_request_logs.sql`, the same file in `scripts/clickhouse/`
- Modify: `internal/schema/schema.go`; under `internal/app/hub-logs-service/`: `dto/logs.go`, `repository/scan.go`, `repository/row_mapping.go`, `repository/logs.go`
- Test: `repository/logs_mapping_test.go`, `repository/integration_test.go`

**Interfaces:**
- Produces: columns `logs String`, `logs_dropped UInt32`; `dto.LogLine{Time, Level, Message string; Meta json.RawMessage "meta,omitempty"}`; `LogEntry.Logs []LogLine "logs,omitempty"`, `LogEntry.LogsDropped uint32 "logs_dropped,omitempty"`.

- [ ] **Step 1: Write the failing tests.** `TestMapLogRowLogs`: `logRow{Logs: `[{"time":"2026-12-24T03:42:01Z","level":"warn","message":"m","meta":{"a":"b"}}]`, LogsDropped: 2}` maps to one line with level `warn` and `LogsDropped == 2`; `""` and `"not json"` give nil `Logs`. Integration: insert a row with lines, assert `GetLogByID` returns them and the list query's entry has nil `Logs`.
- [ ] **Step 2:** `go test ./...`. Expected: FAIL, unknown field `Logs`.
- [ ] **Step 3: Implement.** The script is `ALTER TABLE {{DB}}.{{TABLE}} ADD COLUMN IF NOT EXISTS logs String, ADD COLUMN IF NOT EXISTS logs_dropped UInt32;`, run after `004`. Only `GetLogByID` selects the two columns (`logSelectColumns + ", logs, logs_dropped"`); give `scanLogRow` a variadic `extra ...any` for them.
- [ ] **Step 4:** `go test ./... && go vet ./...`. Expected: PASS. Run the integration test with `CH_TEST_ADDR` against a ClickHouse container; if none can be started, report it as not run.
- [ ] **Step 5:** Commit: `feat(logs): return a request's log lines by id`.

### Task 3: Persist lines (consumer)

**Files (`hub-consumer-service`, under `internal/app/hub-consumer-service/repository/`):**
- Modify: `access_log_event.go`, `access_log_writer.go`
- Test: `access_log_writer_test.go`

**Interfaces:**
- Consumes: event fields `logs`, `logs_dropped` (Task 1); columns (Task 2).
- Produces: `AccessLogEvent.Logs json.RawMessage`, `AccessLogEvent.LogsDropped uint32`.

- [ ] **Step 1: Write the failing test** `TestDecodeLogLines`: an event with one line and `"logs_dropped":3` decodes; `jsonText(event.Logs)` equals the input array; `LogsDropped == 3`. An event without them gives `""` and `0`.
- [ ] **Step 2:** `go test ./...`. Expected: FAIL, unknown field `Logs`.
- [ ] **Step 3:** Add the fields; append `logs, logs_dropped` to the insert columns and `jsonText(doc.Logs), doc.LogsDropped` to `batch.Append`, both last.
- [ ] **Step 4:** `go test ./... && go vet ./...`. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(consumer): persist request log lines`.

### Task 4: Logs tab (UI)

**Files (`fe-hub-logs`, under `src/modules/logs/`):**
- Create: `components/logs-lines.tsx`
- Modify: `logs.types.ts`, `logs.locale.ts`, `components/logs-detail-panel.tsx`
- Leave the untracked `.claude/` and `prototype/` folders alone.

**Interfaces:**
- Consumes: `logs`, `logs_dropped` from `GET /logs/{id}` (Task 2).
- Produces: `logLineSchema` (`time`, `level`, `message`, optional `meta` record); `LogsLines({ lines, dropped })`.

- [ ] **Step 1:** Add the optional `logs` and `logs_dropped` to `logEntrySchema`.
- [ ] **Step 2:** `LogsLines`: one row per line with time (`HH:mm:ss.SSS`, local), level coloured with the existing status tones, message, and `meta` shown on expand with `JsonBlock`. When `dropped > 0`, a first row "N earlier lines were dropped".
- [ ] **Step 3:** Add the tab `Logs (N)` between Response and Actor, only when `log.logs?.length`. Text goes in `logs.locale.ts` (`detailLogs`, `logsDropped`).
- [ ] **Step 4:** `npm run lint && npm run build`. Expected: no errors. Then open the panel in a browser with sample data, with and without lines.
- [ ] **Step 5:** Commit: `feat(logs): show a request's log lines`.

### Task 5: Docs and release preparation (package)

**Files (`pkg-nuha-log-js`):** `README.md`, `docs/INTEGRATE.md`, `docs/HRIS.md`, `AGENTS.md`, `package.json`, `package-lock.json`

- [ ] **Step 1:** Document `captureLogger`, `log`, the limits, and that message text is not redacted: review log calls for passwords and OTPs first. `docs/HRIS.md` gets `accessLog.captureLogger(logger)` next to where the client is created, using HRIS's `config/logger.js` export.
- [ ] **Step 2:** In `AGENTS.md`, replace the field-name rule with: field names follow the Go library, except `logs` and `logs_dropped`, which only this package sends.
- [ ] **Step 3:** Version `0.2.0` in `package.json` and every install line. `npm test`. Expected: PASS.
- [ ] **Step 4:** In the scratchpad, run Express with Sequelize on a PostgreSQL container with a pool of 2: 50 concurrent requests, each logging its ID after a query (promise and transaction forms). Expected: every event holds only its own ID. If it does not, stop and report. If no database can be started, report the check as not run.
- [ ] **Step 5:** Commit: `docs: request log lines, v0.2.0`. Ask before pushing or tagging.
