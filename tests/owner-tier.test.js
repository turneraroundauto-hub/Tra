const test = require("node:test");
const assert = require("node:assert");
const { withOwnerFloor } = require("../credits");

function withEnv(value, fn) {
  const prev = process.env.OWNER_PRO_EMAILS;
  if (value === undefined) delete process.env.OWNER_PRO_EMAILS; else process.env.OWNER_PRO_EMAILS = value;
  try { fn(); } finally {
    if (prev === undefined) delete process.env.OWNER_PRO_EMAILS; else process.env.OWNER_PRO_EMAILS = prev;
  }
}

test("owner override: unset or empty changes nobody", () => {
  for (const v of [undefined, "", " , "]) withEnv(v, () => {
    assert.equal(withOwnerFloor("owner@example.com", "starter"), "starter");
    assert.equal(withOwnerFloor("", "free"), "free");
    assert.equal(withOwnerFloor(undefined, "free"), "free");
  });
});

test("owner override: listed account is at least Pro, Shark is kept", () => withEnv("a@example.com, Owner@Example.com", () => {
  assert.equal(withOwnerFloor("owner@example.com", "starter"), "pro");
  assert.equal(withOwnerFloor(" OWNER@example.com ", "free"), "pro");
  assert.equal(withOwnerFloor("owner@example.com", "pro"), "pro");
  assert.equal(withOwnerFloor("owner@example.com", "shark"), "shark");
}));

test("owner override: other accounts keep their tier, no partial matches", () => withEnv("owner@example.com", () => {
  assert.equal(withOwnerFloor("someone@example.com", "starter"), "starter");
  assert.equal(withOwnerFloor("notowner@example.com", "free"), "free");
}));
