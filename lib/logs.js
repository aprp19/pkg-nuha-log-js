"use strict";
const util = require("node:util");
const { StringDecoder } = require("node:string_decoder");
const { limit } = require("./payload");
const { currentScope } = require("./scope");

const LEVEL = Symbol.for("level"); // winston's own symbols
const SPLAT = Symbol.for("splat");
const CAPTURED = Symbol("accesslog.captured"); // inherited by child loggers
const FORMAT = /%[scdjifoO%]/;
const STATEMENT_KEYS = new Set(["sql", "parameters", "bind"]);
const MAX_PART = 4096; // bytes, for a message and for meta
const MAX_WORK = 64 * 1024; // redaction budget for one value

const isObject = (value) => value !== null && typeof value === "object";

// Database errors carry the statement and its values.
function dropStatements(value) {
  if (Array.isArray(value)) return value.map(dropStatements);
  if (!isObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !STATEMENT_KEYS.has(key))
      .map(([key, item]) => [key, dropStatements(item)]),
  );
}

// Cuts at a character boundary.
const cut = (text) =>
  Buffer.byteLength(text) <= MAX_PART ? text : new StringDecoder().write(Buffer.from(text).subarray(0, MAX_PART));

function createLogCapture({ redact, safe, maxLines = 100, maxBytes = 32 * 1024 }) {
  const clean = (value) => dropStatements(redact(value, MAX_WORK));
  const text = (value) => (isObject(value) ? JSON.stringify(clean(value)) : String(value ?? ""));

  function record(scope, level, message, meta) {
    const line = { time: new Date().toISOString(), level: String(level), message: cut(text(message)) };
    if (meta !== undefined) {
      const cleaned = clean(isObject(meta) ? meta : { value: meta });
      if (!isObject(cleaned) || Object.keys(cleaned).length) line.meta = limit(cleaned, MAX_PART);
    }
    const size = Buffer.byteLength(JSON.stringify(line)) + 1; // and its comma
    scope.logs.push(line);
    scope.logSizes.push(size);
    scope.logBytes += size;
    while (scope.logs.length > maxLines || scope.logBytes + 1 > maxBytes) {
      scope.logs.shift();
      scope.logBytes -= scope.logSizes.shift();
      scope.logsDropped++;
    }
  }

  // info is what winston is about to write; it must not be changed.
  function recordInfo(scope, info) {
    const { level, message, ...meta } = Object.fromEntries(Object.keys(info).map((key) => [key, info[key]]));
    if (info.stack) meta.stack = info.stack; // not enumerable when info is an Error
    const splat = info[SPLAT];
    const formatted = splat && typeof message === "string" && FORMAT.test(message)
      ? util.format(message, ...splat.map((arg) => (isObject(arg) ? clean(arg) : arg)))
      : info.message;
    record(scope, info[LEVEL] ?? info.level, formatted, Object.keys(meta).length ? meta : undefined);
  }

  return {
    // winston calls write synchronously from the log call; transports and
    // formats may run later, inside another request.
    captureLogger(logger) {
      safe(() => {
        if (logger[CAPTURED]) return;
        const write = logger.write;
        if (typeof write !== "function") throw new Error("captureLogger needs a winston logger; use log() for others");
        logger.write = function (info, ...rest) {
          const scope = currentScope();
          if (scope && isObject(info)) {
            safe(() => {
              if (this.silent || this.isLevelEnabled?.(info[LEVEL] ?? info.level) === false) return;
              recordInfo(scope, info);
            });
          }
          return write.call(this, info, ...rest);
        };
        logger[CAPTURED] = true;
      });
    },
    log(level, message, meta) {
      safe(() => {
        const scope = currentScope();
        if (scope) record(scope, level, message, meta);
      });
    },
  };
}

module.exports = { createLogCapture };
