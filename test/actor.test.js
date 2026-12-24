const test = require("node:test");
const assert = require("node:assert");
const { createActorResolver } = require("../lib/actor");

const jwt = (claims) => `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;
const request = (headers = {}, user) => ({ header: (name) => headers[name.toLowerCase()], user });
const resolve = (config, headers, user) => createActorResolver(config)(request(headers, user));

test("reads a bearer JWT", () => {
  assert.deepStrictEqual(
    resolve({}, { authorization: `Bearer ${jwt({ iduser: "7", username: "a", email: "e@x.test" })}` }),
    { user_id: 7, user_email: "e@x.test", user_name: "a" });
});

test("a UUID is not a user id; uuidClaims holds it", () => {
  const headers = { authorization: `Bearer ${jwt({ sub: "3f2a-11", id: 1.5 })}` };
  assert.deepStrictEqual(resolve({}, headers), {});
  assert.deepStrictEqual(resolve({ uuidClaims: ["sub"] }, headers), { user_uuid: "3f2a-11" });
});

test("a bare token works in a custom header but not in authorization", () => {
  const token = jwt({ username: "a" });
  assert.deepStrictEqual(resolve({ tokenHeaders: ["token", "authorization"] }, { token }), { user_name: "a" });
  assert.deepStrictEqual(resolve({ tokenHeaders: ["token", "authorization"] }, { authorization: token }), {});
});

test("reads a token from a cookie, and an empty list turns that off", () => {
  const headers = { cookie: `a=1; session=${jwt({ name: "c" })}` };
  assert.deepStrictEqual(resolve({}, headers), { user_name: "c" });
  assert.deepStrictEqual(resolve({ cookieNames: [] }, headers), {});
});

test("priority orders token and user", () => {
  const headers = { authorization: `Bearer ${jwt({ name: "t" })}` };
  assert.strictEqual(resolve({}, headers, { name: "u" }).user_name, "t");
  assert.strictEqual(resolve({ priority: "context" }, headers, { name: "u" }).user_name, "u");
});

test("attributes: claim beats header, header fills, objects are skipped", () => {
  const config = { attributes: { role: { claims: ["kode_role"], headers: ["x-role"] }, site: { headers: ["x-site"] }, org: { claims: ["org"] } } };
  assert.deepStrictEqual(
    resolve(config, { "x-role": "forged", "x-site": "s1" }, { kode_role: 5, org: { id: 1 } }),
    { attributes: { role: "5", site: "s1" } });
});

test("a tenant claim beats the header", () => {
  const headers = { "x-tenant-id": "h" };
  assert.strictEqual(resolve({}, headers).tenant_hub_id, "h");
  assert.strictEqual(resolve({ tenantClaims: ["tenant"] }, headers, { tenant: "c" }).tenant_hub_id, "c");
});

test("ignores a string user and a malformed token", () => {
  assert.deepStrictEqual(resolve({}, { authorization: "Bearer a.!!.c" }, "abc"), {});
  assert.deepStrictEqual(resolve({}, { authorization: "Bearer a.bnVsbA.c" }, ["x"]), {});
});

test("converts a model object with toJSON", () => {
  class Model { toJSON() { return { name: "m" }; } }
  assert.deepStrictEqual(resolve({}, {}, new Model()), { user_name: "m" });
});

test("disableJwt and claimsParser", () => {
  const headers = { authorization: `Bearer ${jwt({ name: "t" })}` };
  assert.deepStrictEqual(resolve({ disableJwt: true }, headers), {});
  assert.deepStrictEqual(resolve({ claimsParser: () => ({ name: "p" }) }, headers), { user_name: "p" });
  assert.deepStrictEqual(resolve({ claimsParser: () => { throw new Error("x"); } }, headers, { email: "e" }), { user_email: "e" });
});
