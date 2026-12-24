const test = require("node:test");
const assert = require("node:assert");
const { createRedactor } = require("../lib/redact");
const { limit, omitted, parseText } = require("../lib/payload");

test("redacts built-in and extra keys, ignoring case, - and _", () => {
  const r = createRedactor(["no_ktp"]);
  assert.deepStrictEqual(
    r.value({ "Access-Token": "a", newPassword: "b", noKtp: "c", list: [{ PIN: "1" }], name: "x" }),
    { "Access-Token": "[REDACTED]", newPassword: "[REDACTED]", noKtp: "[REDACTED]", list: [{ PIN: "[REDACTED]" }], name: "x" });
});

test("redactMatch adds keys", () => {
  const r = createRedactor([], (key) => key.startsWith("x"));
  assert.deepStrictEqual(r.value({ xa: 1, b: 2 }), { xa: "[REDACTED]", b: 2 });
});

test("handles cycles, BigInt, buffers and toJSON", () => {
  const r = createRedactor();
  const cyc = {};
  cyc.self = cyc;
  assert.deepStrictEqual(r.value({ cyc, n: 10n, b: Buffer.alloc(3) }), { cyc: { self: "[UNSERIALIZABLE]" }, n: "10", b: "<3 bytes>" });
  assert.deepStrictEqual(r.value({ m: { toJSON: () => ({ password: "p" }) } }), { m: { password: "[REDACTED]" } });
  const same = { a: 1 };
  assert.deepStrictEqual(r.value({ one: same, two: same }), { one: { a: 1 }, two: { a: 1 } });
});

test("limits, omits and parses", () => {
  assert.deepStrictEqual(limit({ a: "xxxxxxxxxx" }, 8), { _truncated: true, _raw: '{"a":"xx' });
  assert.deepStrictEqual(limit({ a: 1 }, 100), { a: 1 });
  assert.deepStrictEqual(omitted("why"), { _truncated: true, _omitted: "why" });
  assert.deepStrictEqual(parseText('{"password":'), { _truncated: true, _omitted: "unparseable JSON" });
  assert.deepStrictEqual(parseText('{"a":1}'), { a: 1 });
  assert.strictEqual(parseText("plain words"), "plain words");
  assert.strictEqual(parseText(""), undefined);
});
