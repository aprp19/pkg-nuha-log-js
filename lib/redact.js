"use strict";

const REDACTED = "[REDACTED]";
const UNSERIALIZABLE = "[UNSERIALIZABLE]";
const MAX_DEPTH = 100;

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
    if (keys.has(normalize(key))) return true;
    if (!match) return false;
    try {
      return !!match(key);
    } catch {
      return true; // a broken matcher must not expose the value
    }
  };

  // Returns a JSON-safe, redacted copy.
  function copy(value, parents, depth) {
    if (typeof value === "bigint") return value.toString();
    if (typeof value === "number") return Number.isFinite(value) ? value : UNSERIALIZABLE;
    if (typeof value === "function" || typeof value === "symbol") return undefined;
    if (value === null || typeof value !== "object") return value;
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return `<${value.byteLength} bytes>`;
    if (parents.has(value) || depth > MAX_DEPTH) return UNSERIALIZABLE;

    parents.add(value);
    try {
      if (typeof value.toJSON === "function") return copy(value.toJSON(), parents, depth + 1);
      if (Array.isArray(value)) return value.map((item) => copy(item, parents, depth + 1));
      return Object.fromEntries(
        Object.keys(value).map((key) => [key, sensitive(key) ? REDACTED : copy(value[key], parents, depth + 1)]),
      );
    } catch {
      return UNSERIALIZABLE;
    } finally {
      parents.delete(value);
    }
  }

  return { value: (value) => copy(value, new Set(), 0) };
}

module.exports = { createRedactor };
