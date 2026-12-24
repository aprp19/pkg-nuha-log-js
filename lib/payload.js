"use strict";

const omitted = (reason) => ({ _truncated: true, _omitted: reason });

const ignore = () => {};

// True for a promise. Hooks are synchronous, so it is dropped without letting a
// rejection reach the process.
function discard(value) {
  if (typeof value?.then !== "function") return false;
  value.then(ignore, ignore);
  return true;
}

// Replaces a value whose encoded form exceeds maxBytes with a preview.
// The value must already be redacted.
function limit(value, maxBytes) {
  if (value === undefined || value === null || !(maxBytes > 0)) return value;
  const data = typeof value === "string" ? value : JSON.stringify(value);
  if (data === undefined || Buffer.byteLength(data) <= maxBytes) return value;
  return { _truncated: true, _raw: Buffer.from(data).subarray(0, maxBytes).toString() };
}

// Turns a body received as text into a value that can be redacted.
function parseText(text) {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    const start = text.trimStart()[0];
    // Looks like JSON but is not, so it cannot be redacted.
    return start === "{" || start === "[" ? omitted("unparseable JSON") : text;
  }
}

module.exports = { limit, omitted, parseText, discard };
