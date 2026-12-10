// Template for tests/zerobounce-readiness.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'zerobounce-readiness.js');
const src = fs.readFileSync(SCRIPT, 'utf8');

test('readiness script only reads: no validate calls, no writes', () => {
  assert.ok(!/\/v2\/validate|validatebatch|bulkapi/.test(src), 'must not call a credit-spending endpoint');
  assert.ok(/getcredits/.test(src));
  assert.ok(/BEGIN TRANSACTION READ ONLY/.test(src));
  assert.ok(/ROLLBACK/.test(src));
  assert.ok(!/\b(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|DROP|CREATE)\b/.test(src.replace(/\/\/.*$/gm, '')), 'no write SQL');
});

test('readiness script prints counts and credits from a stub database', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zbr-'));
  fs.mkdirSync(path.join(dir, 'pg'));
  fs.writeFileSync(path.join(dir, 'pg', 'index.js'), `
    const log = [];
    class Pool {
      async connect() { return {
        query: async (sql) => { log.push(sql.trim().split(/\\s+/).slice(0, 3).join(' '));
          if (/COUNT\\(\\*\\)/.test(sql)) return { rows: [{ eligible: 1200, never_checked: 300, valid_recent: 500, valid_older: 350, not_valid: 50 }] };
          return { rows: [] }; },
        release() { process.stdout.write('QUERIES:' + JSON.stringify(log) + '\\n'); } }; }
      async end() {}
    }
    module.exports = { Pool };`);
  // Point require('pg') at the stub even when the real pg is installed.
  const hook = path.join(dir, 'hook.js');
  fs.writeFileSync(hook, `
    const Module = require('module');
    const orig = Module._resolveFilename;
    Module._resolveFilename = function (req, ...rest) {
      if (req === 'pg') return ${JSON.stringify(path.join(dir, 'pg', 'index.js'))};
      return orig.call(this, req, ...rest);
    };`);
  const env = { ...process.env, DATABASE_URL: 'postgres://stub/stub' };
  delete env.ZEROBOUNCE_API_KEY; delete env.DATABASE_PUBLIC_URL; delete env.ZB_READINESS_DB_URL;
  const r = spawnSync(process.execPath, ['--require', hook, SCRIPT], { cwd: path.join(__dirname, '..'), env, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /ZEROBOUNCE_API_KEY is not set/);
  assert.match(r.stdout, /could be enrolled: 1,200/);
  assert.match(r.stdout, /never-checked addresses: 300/);
  assert.match(r.stdout, /older than 30 days: 650/);
  assert.match(r.stdout, /Nothing was validated, written or sent/);
  const q = JSON.parse(r.stdout.match(/QUERIES:(.*)/)[1]);
  assert.strictEqual(q[0], 'BEGIN TRANSACTION READ');
  assert.strictEqual(q[q.length - 1], 'ROLLBACK');
});
