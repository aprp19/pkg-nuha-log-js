"use strict";
const { AsyncLocalStorage } = require("node:async_hooks");
const { randomBytes } = require("node:crypto");

const storage = new AsyncLocalStorage();
const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/i;

// One per request: its trace IDs and the error detail collected for it.
function createScope(incoming) {
  const match = TRACEPARENT.exec(String(incoming ?? "").trim());
  return {
    traceId: match ? match[1].toLowerCase() : randomBytes(16).toString("hex"),
    spanId: randomBytes(8).toString("hex"),
    parentSpanId: match ? match[2].toLowerCase() : "",
    message: "",
    cause: "",
    context: {},
    thrown: null,
    logs: [],
    logSizes: [],
    logBytes: 0,
    logsDropped: 0,
  };
}

const runInScope = (scope, fn) => storage.run(scope, fn);
const currentScope = () => storage.getStore();
const traceparent = (scope) => `00-${scope.traceId}-${scope.spanId}-01`;

// An object is only used for its message: turned into text it would skip redaction.
function textOf(value) {
  if (value && typeof value === "object") return typeof value.message === "string" ? value.message : "";
  return value ? String(value) : "";
}

function addError(scope, { message, cause, context } = {}) {
  scope.message = textOf(message) || scope.message;
  scope.cause = textOf(cause) || scope.cause;
  if (context) Object.assign(scope.context, context);
}

module.exports = { createScope, runInScope, currentScope, traceparent, addError, textOf };
