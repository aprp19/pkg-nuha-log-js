"use strict";
const util = require("node:util");
const { StringDecoder } = require("node:string_decoder");
const { limit } = require("./payload");
const { currentScope } = require("./scope");

const LEVEL = Symbol.for("level"); // winston's own symbols
const SPLAT = Symbol.for("splat");
const CAPTURED = Symbol("accesslog.captured"); // inherited by child loggers
const FORMAT = /%[scdjifoO%]/;
const DROPPED_KEYS = new Set(["sql", "parameters", "bind", "_header"]);
const URL_KEYS = ["url", "baseURL", "path", "originalUrl"];
const MAX_PART = 4096; // bytes, for a message and for meta
const MAX_WORK = 64 * 1024; // redaction budget for one value

const isObject = (value) => value !== null && typeof value === "object";

const pick = (object, keys) =>
  isObject(object) ? Object.fromEntries(keys.map((key) => [key, object[key]])) : undefined;

// What an object in a line's fields is stored as, before redaction.
function reshape(value) {
  const failed = value instanceof Error || value.isAxiosError;
  // Dates and the like are stored as their own toJSON says.
  if (!failed && typeof value.toJSON === "function") return value;
  const shape = {};
  // Not enumerable on an Error, so a plain copy would lose why it failed.
  if (value instanceof Error) Object.assign(shape, { message: value.message, stack: value.stack });
  for (const key of Object.keys(value)) {
    // Database errors carry the statement and its values, sockets their headers.
    if (!DROPPED_KEYS.has(key) && key !== "toJSON") shape[key] = value[key];
  }
  // HTTP client errors carry the whole request, with its credentials in strings.
  if (shape.isAxiosError) {
    delete shape.request;
    shape.config = pick(shape.config, ["method", "baseURL", "url"]);
    shape.response = pick(shape.response, ["status", "data"]);
  }
  for (const key of URL_KEYS) {
    if (typeof shape[key] === "string") shape[key] = shape[key].split("?")[0];
  }
  return shape;
}

// Cuts at a character boundary.
const cut = (text) =>
  Buffer.byteLength(text) <= MAX_PART ? text : new StringDecoder().write(Buffer.from(text).subarray(0, MAX_PART));

function createLogCapture({ redact, safe, maxLines = 100, maxBytes = 32 * 1024 }) {
  const clean = (value) => redact(value, MAX_WORK, reshape);
  function text(value) {
    if (value instanceof Error) return String(value.message);
    return isObject(value) ? JSON.stringify(clean(value)) : String(value ?? "");
  }

  function record(scope, level, message, meta) {
    const line = { time: new Date().toISOString(), level: String(level), message: cut(text(message)) };
    if (meta !== undefined) {
      let cleaned = clean(meta);
      // The log hub expects an object.
      if (!isObject(cleaned) || Array.isArray(cleaned)) cleaned = { value: cleaned };
      if (Object.keys(cleaned).length) line.meta = limit(cleaned, MAX_PART);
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
    const splat = info[SPLAT] ?? [];
    let formatted = info.message;
    if (splat.length && typeof message === "string" && FORMAT.test(message)) {
      formatted = util.format(message, ...splat.map((arg) =>
        arg instanceof Error ? String(arg) : isObject(arg) ? clean(arg) : arg));
    } else {
      // winston prints extra strings and numbers but does not put them in info.
      const extra = splat.filter((arg) => arg !== null && typeof arg !== "object" && arg !== undefined);
      if (extra.length) formatted = [text(formatted), ...extra].join(" ");
    }
    if (formatted instanceof Error) meta.stack ??= formatted.stack;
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
