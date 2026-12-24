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

test("redacts keys that carry a password, token, secret, OTP or PIN under other names", () => {
  const r = createRedactor();
  const sensitive = ["password_new", "password_old", "oldpassword", "pin_confirmation", "payroll_pin_setup_token",
    "token_reset_password", "code_otp", "otpCode", "secret_key_mesin", "newPIN", "userTokens"];
  for (const [key, value] of Object.entries(r.value(Object.fromEntries(sensitive.map((key) => [key, "v"]))))) {
    assert.strictEqual(value, "[REDACTED]", key);
  }
  const plain = { is_bypass: 1, mapping_id: 2, shipping: 3, spinner: 4, username: 5 };
  assert.deepStrictEqual(r.value(plain), plain);
});

test("stops copying a value that is over its budget", () => {
  const r = createRedactor();
  let read = 0;
  const list = Array.from({ length: 1000 }, () => ({ get note() { read++; return "x".repeat(100); } }));
  assert.deepStrictEqual(r.value(list, 1000), { _truncated: true, _omitted: "body exceeds capture limit" });
  assert.ok(read < 20, String(read));
  assert.deepStrictEqual(r.value({ a: "b" }, 1000), { a: "b" });
});
