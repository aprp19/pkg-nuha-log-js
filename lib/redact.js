"use strict";
const { omitted, discard } = require("./payload");

const REDACTED = "[REDACTED]";
const UNSERIALIZABLE = "[UNSERIALIZABLE]";
const MAX_DEPTH = 100;
const OVER_BUDGET = Symbol("over budget");

// Also sensitive as part of a longer name, such as password_new or code_otp.
const ANYWHERE = /password|passwd|secret|token/;
const AS_A_WORD = new Set(["otp", "otps", "pin", "pins"]);

const words = (key) => String(key)
  .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
  .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
  .toLowerCase()
  .split(/[^a-z0-9]+/);

// Same list as defaultSensitiveKeys in the Go library. It can only be added to.
const DEFAULT_KEYS = [
  "password", "new_password", "old_password", "current_password",
  "confirm_password", "password_confirmation",
  "token", "access_token", "refresh_token", "id_token", "document_token",
  "authorization", "proxy_authorization", "grpcgateway_authorization",
  "cookie", "set_cookie", "grpcgateway_cookie",
  "secret", "client_secret", "private_key",
  "api_key", "x_api_key", "x_ingest_key",
  "access_code", "otp", "pin",
];

const normalize = (key) => String(key).toLowerCase().replace(/[-_]/g, "");

function createRedactor(extraKeys = [], match) {
  const keys = new Set([...DEFAULT_KEYS, ...extraKeys].map(normalize));
  const sensitive = (key) => {
    const name = normalize(key);
    if (keys.has(name) || ANYWHERE.test(name) || words(key).some((word) => AS_A_WORD.has(word))) return true;
    if (!match) return false;
    try {
      const result = match(key);
      return discard(result) || !!result;
    } catch {
      return true; // a broken matcher must not expose the value
    }
  };

  // Returns a JSON-safe, redacted copy. reshape(object) may return a stand-in.
  function copy(value, parents, depth, budget, reshape) {
    budget.left -= typeof value === "string" ? value.length + 1 : 1;
    if (budget.left < 0) throw OVER_BUDGET;
    if (typeof value === "bigint") return value.toString();
    if (typeof value === "number") return Number.isFinite(value) ? value : UNSERIALIZABLE;
    if (typeof value === "function" || typeof value === "symbol") return undefined;
    if (value === null || typeof value !== "object") return value;
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return `<${value.byteLength} bytes>`;
    if (parents.has(value) || depth > MAX_DEPTH) return UNSERIALIZABLE;

    parents.add(value);
    try {
      // Before toJSON: an object's own toJSON would bypass the reshaping.
      const shape = reshape && !Array.isArray(value) ? reshape(value) : value;
      if (typeof shape.toJSON === "function") return copy(shape.toJSON(), parents, depth + 1, budget, reshape);
      if (Array.isArray(value)) return value.map((item) => copy(item, parents, depth + 1, budget, reshape));
      return Object.fromEntries(
        Object.keys(shape).map((key) => {
          budget.left -= key.length;
          return [key, sensitive(key) ? REDACTED : copy(shape[key], parents, depth + 1, budget, reshape)];
        }),
      );
    } catch (err) {
      if (err === OVER_BUDGET) throw err;
      return UNSERIALIZABLE;
    } finally {
      parents.delete(value);
    }
  }

  // maxBytes is a rough limit on the work done for one value.
  return {
    value(value, maxBytes = Infinity, reshape) {
      try {
        return copy(value, new Set(), 0, { left: maxBytes }, reshape);
      } catch (err) {
        if (err !== OVER_BUDGET) throw err;
        return omitted("body exceeds capture limit");
      }
    },
  };
}

module.exports = { createRedactor };
