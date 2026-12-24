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
  };
}

const runInScope = (scope, fn) => storage.run(scope, fn);
const currentScope = () => storage.getStore();
const traceparent = (scope) => `00-${scope.traceId}-${scope.spanId}-01`;

function addError(scope, { message, cause, context } = {}) {
  if (message) scope.message = String(message);
  if (cause) scope.cause = String(cause instanceof Error ? cause.message : cause);
  if (context) Object.assign(scope.context, context);
}

module.exports = { createScope, runInScope, currentScope, traceparent, addError };
