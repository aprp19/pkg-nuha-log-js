const test = require("node:test");
const assert = require("node:assert");
const { createScope, runInScope, currentScope, traceparent, addError } = require("../lib/scope");

const T = "0AF7651916CD43DD8448EB211C80319C";
const S = "B7AD6B7169203331";

test("continues an incoming trace", () => {
  const scope = createScope(`00-${T}-${S}-01`);
  assert.strictEqual(scope.traceId, T.toLowerCase());
  assert.strictEqual(scope.parentSpanId, S.toLowerCase());
  assert.match(scope.spanId, /^[0-9a-f]{16}$/);
  assert.notStrictEqual(scope.spanId, S.toLowerCase());
  assert.strictEqual(traceparent(scope), `00-${scope.traceId}-${scope.spanId}-01`);
});

test("starts a new trace for a missing or invalid header", () => {
  for (const value of [undefined, "junk", `01-${T}-${S}-01`, `00-${T}-${S}`]) {
    const scope = createScope(value);
    assert.match(scope.traceId, /^[0-9a-f]{32}$/);
    assert.notStrictEqual(scope.traceId, T.toLowerCase());
    assert.strictEqual(scope.parentSpanId, "");
  }
});

test("the scope is visible across await", async () => {
  const scope = createScope();
  await runInScope(scope, async () => {
    await null;
    assert.strictEqual(currentScope(), scope);
  });
  assert.strictEqual(currentScope(), undefined);
});

test("addError keeps non-empty values and merges context", () => {
  const scope = createScope();
  addError(scope, { message: "m", context: { a: 1 } });
  addError(scope, { cause: "c", context: { b: 2 } });
  addError(scope, { message: "" });
  assert.deepStrictEqual([scope.message, scope.cause, scope.context], ["m", "c", { a: 1, b: 2 }]);
});

test("an error detail that is an object is never stringified into the event", () => {
  const scope = createScope();
  addError(scope, { message: { any: 1 }, cause: { password: "p" } });
  assert.deepStrictEqual([scope.message, scope.cause], ["", ""]);
  addError(scope, { cause: { message: "duplicate key" } });
  assert.strictEqual(scope.cause, "duplicate key");
});
