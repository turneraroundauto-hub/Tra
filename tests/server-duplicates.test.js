// Guard (Dec 22, 2026): a second top-level `function foo` in server.js
// silently replaces the first (hoisting), with no error. A probe's
// etClock(ms) helper replaced the real etClock(ts) and broke every Gate 3
// bar fetch and the grading sweep. Every top-level function name must be unique.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

test('server.js has no duplicate top-level function names', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const seen = new Map();
  const dups = [];
  src.split('\n').forEach((line, i) => {
    const m = line.match(/^(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/);
    if (!m) return;
    if (seen.has(m[1])) dups.push(`${m[1]} (lines ${seen.get(m[1])} and ${i + 1})`);
    else seen.set(m[1], i + 1);
  });
  assert.deepStrictEqual(dups, []);
});
