// resolveDispute() must suppress on removal (services/profile-disputes.js).
//
// The gap this covers: resolving a dispute as "removed" set removed_at and
// closed the dispute but never wrote profile_suppressions, the only table the
// BEFORE INSERT guard in migrations/007 consults. Found on LAW 2026-09-16 and
// on ACC 2026-12-07 (D-2), where a name variant scraped by
// sme-intelligence-backend would have re-created the removed profile.
//
// Layer 1 (always runs): source-text assertions that the write happens inside
// resolveDispute's transaction and only for 'removed'.
// Layer 2 (runs when DISPUTE_TEST_DATABASE_URL is set, e.g.
// postgresql://localhost/dispute_test_acc): the real service against a real
// Postgres with migrations 007 + the dispute columns applied: removal writes the row, the
// trigger then blocks the re-import, and corrected/restored write nothing.

const fs = require('fs');
const path = require('path');
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');

const disputes = require('../services/profile-disputes');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const TABLE = disputes.PLATFORM.table;

// ---------------------------------------------------------------- pure

test('the suppression write is inside resolveDispute, not after it', () => {
  const src = read('services/profile-disputes.js');
  const fn = src.slice(src.indexOf('async function resolveDispute'), src.indexOf('async function listOpen'));
  const call = fn.indexOf('suppressRemoval(client');
  const commit = fn.indexOf("await client.query('COMMIT')");
  assert.ok(call > 0, 'resolveDispute must call suppressRemoval');
  assert.ok(call < commit, 'suppressRemoval must run before COMMIT, in the same transaction');
  assert.match(fn, /suppressRemoval\(client/, 'must use the transaction client, not the pool');
});

test('only the removed branch suppresses', () => {
  const src = read('services/profile-disputes.js');
  const fn = src.slice(src.indexOf('async function resolveDispute'), src.indexOf('async function listOpen'));
  const removedBranch = fn.slice(fn.indexOf("if (resolution === 'removed')"), fn.indexOf('} else {'));
  assert.match(removedBranch, /suppressRemoval/, 'removed branch suppresses');
  const elseBranch = fn.slice(fn.indexOf('} else {'), fn.indexOf("await client.query('COMMIT')"));
  assert.doesNotMatch(elseBranch, /suppressRemoval/, 'corrected/restored must not suppress');
});

test('keys come from the SQL functions, so they match the trigger by construction', () => {
  const src = read('services/profile-disputes.js');
  const fn = src.slice(src.indexOf('async function suppressRemoval'), src.indexOf('async function resolveDispute'));
  assert.match(fn, /ps_name_key\(/, 'name keys built by ps_name_key()');
  assert.match(fn, /ps_province_code\(/, 'province built by ps_province_code()');
  assert.match(fn, /ON CONFLICT \(name_key, COALESCE\(province_code, '\*\*'\)\) DO UPDATE/, 'idempotent on the real unique index');
  assert.match(fn, /SAVEPOINT ps_suppress/, 'guarded so INV without a suppression migration still resolves');
});

// ------------------------------------------------------------ database

const DB_URL = process.env.DISPUTE_TEST_DATABASE_URL;
describe('resolveDispute + suppression against Postgres', { skip: DB_URL ? false : 'set DISPUTE_TEST_DATABASE_URL to run' }, () => {
  const { Pool } = require('pg');
  let pool;

  const open = (profileId, reason = 'remove') =>
    disputes.openDispute(pool, { profileId, reason, details: 'please remove me', requesterEmail: 'requester@example.ca' });
  const resolve = (disputeId, resolution) =>
    disputes.resolveDispute(pool, { disputeId, resolution, resolvedBy: 'admin@test' });
  const supRows = (ref) =>
    pool.query(`SELECT * FROM profile_suppressions WHERE subject_ref = $1 ORDER BY id`, [ref]).then((r) => r.rows);

  /** What the registry scraper would INSERT. Returns the id, or null if the trigger dropped it. */
  async function registryInsert({ first, last, full, province, email = null, bar = null }) {
    const r = await pool.query(
      `INSERT INTO ${TABLE} (first_name, last_name, full_name, province, email, permit_number, source)
       VALUES ($1,$2,$3,$4,$5,$6,'cpa-registry-sync') RETURNING id`,
      [first, last, full, province, email, bar]
    );
    return r.rows[0] ? r.rows[0].id : null;
  }

  async function seed(first, last, province, email, bar) {
    const r = await pool.query(
      `INSERT INTO ${TABLE} (first_name, last_name, full_name, province, email, permit_number, source)
       VALUES ($1,$2,$3,$4,$5,$6,'seed') RETURNING id`,
      [first, last, `${first} ${last}`, province, email, bar]
    );
    return r.rows[0].id;
  }

  before(async () => {
    pool = new Pool({ connectionString: DB_URL });
    await pool.query(`DROP TRIGGER IF EXISTS trg_ps_block_suppressed_cpa ON ${TABLE};`);
    await pool.query(`DROP TABLE IF EXISTS profile_suppression_hits; DROP TABLE IF EXISTS profile_suppressions;
                      DROP TABLE IF EXISTS profile_disputes; DROP TABLE IF EXISTS outreach_unsubscribes; DROP TABLE IF EXISTS ${TABLE};`);
    // Closer to production than the older dispute test's table: the trigger and
    // the suppression insert both read permit_number and source.
    await pool.query(`CREATE TABLE ${TABLE} (
      id SERIAL PRIMARY KEY, first_name VARCHAR(255), last_name VARCHAR(255), full_name VARCHAR(500),
      firm_name VARCHAR(500), city VARCHAR(255), province VARCHAR(100), designation VARCHAR(100),
      email VARCHAR(255), enriched_email VARCHAR(255), permit_number VARCHAR(100), source VARCHAR(100),
      claim_status VARCHAR(50), status VARCHAR(50) DEFAULT 'active', is_misclassified BOOLEAN,
      has_enrichment_collision BOOLEAN, is_generic_inbox BOOLEAN, collision_count INTEGER, generated_bio TEXT)`);
    await pool.query(`CREATE TABLE outreach_unsubscribes (id SERIAL PRIMARY KEY, email VARCHAR(255) NOT NULL UNIQUE,
      unsubscribe_token VARCHAR(255), reason TEXT, unsubscribed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`);
    await pool.query(read('migrations/007-profile-suppressions.sql'));   // suppression list + trigger
    await disputes.ensureSchema(pool);                                    // 006: dispute_pending / removed_at
  });

  after(async () => { if (pool) await pool.end(); });

  test('removed: the suppression row lands in the same transaction as the hide', async () => {
    const id = await seed('Jonah', 'Alderline', 'Ontario', 'jonah.alderline@example.com', 'CPAO-111');
    const d = await open(id);
    const res = await resolve(d.dispute.id, 'removed');

    assert.strictEqual(res.suppression.ok, true);
    assert.strictEqual(res.suppression.created, true);
    assert.ok(res.profile.removed_at, 'removed_at set');

    const rows = await supRows(`dispute/D-${d.dispute.id}`);
    assert.strictEqual(rows.length, 1);
    const s = rows[0];
    assert.strictEqual(s.name_key, 'jonahalderline');
    assert.strictEqual(s.name_key_rev, 'alderlinejonah');
    assert.strictEqual(s.province_code, 'ON', 'province normalised from "Ontario"');
    assert.strictEqual(s.registry_id, 'CPAO-111');
    assert.deepStrictEqual(s.removed_profile_ids, [id]);
    assert.ok(s.emails.includes('jonah.alderline@example.com'), 'row addresses carried onto the list');
    assert.ok(s.removed_at, 'removed_at stamped on the suppression');
  });

  test('and the registry sync can no longer re-create him', async () => {
    // same spelling
    assert.strictEqual(await registryInsert({ first: 'Jonah', last: 'Alderline', full: 'Jonah Alderline', province: 'Ontario' }), null);
    // reversed order, as other scrapers emit it
    assert.strictEqual(await registryInsert({ first: null, last: null, full: 'Alderline, Jonah', province: 'ON' }), null);
    // matched by address even under a different name
    assert.strictEqual(await registryInsert({ first: 'J.', last: 'Alderline-Smith', full: 'J. Alderline-Smith', province: 'ON', email: 'jonah.alderline@example.com' }), null);

    const hits = await pool.query(`SELECT matched_on FROM profile_suppression_hits ORDER BY id`);
    assert.strictEqual(hits.rows.length, 3, 'every blocked insert is logged as evidence');
    assert.ok(hits.rows.some((h) => h.matched_on === 'email'), 'the address match is recorded as such');
  });

  test('a different person with the same surname in another province is left alone', async () => {
    const other = await registryInsert({ first: 'Marie', last: 'Alderline', full: 'Marie Alderline', province: 'British Columbia' });
    assert.ok(other, 'unrelated CPA still imports');
  });

  test('restored: nothing is suppressed and the profile comes back', async () => {
    const id = await seed('Ada', 'Restored', 'Ontario', 'ada@example.ca', null);
    const d = await open(id, 'correct');
    const res = await resolve(d.dispute.id, 'restored');

    assert.strictEqual(res.suppression, null, 'restored must not suppress');
    assert.strictEqual(res.visible, true);
    assert.strictEqual((await supRows(`dispute/D-${d.dispute.id}`)).length, 0);
    assert.ok(await registryInsert({ first: 'Ada', last: 'Restored', full: 'Ada Restored', province: 'ON' }),
      'and the sync is still allowed to import her');
  });

  test('corrected: nothing is suppressed either', async () => {
    const id = await seed('Cora', 'Corrected', 'Quebec', 'cora@example.ca', null);
    const d = await open(id, 'correct');
    const res = await resolve(d.dispute.id, 'corrected');
    assert.strictEqual(res.suppression, null);
    assert.strictEqual((await supRows(`dispute/D-${d.dispute.id}`)).length, 0);
  });

  test('idempotent: a second removal for the same person merges, it does not fail', async () => {
    const id = await seed('Piers', 'Birchwood', 'British Columbia', 'piers.birchwood@example.com', null);
    const first = await resolve((await open(id)).dispute.id, 'removed');
    assert.strictEqual(first.suppression.created, true);

    // A second dispute on the same profile, resolved the same way.
    const second = await resolve((await open(id)).dispute.id, 'removed');
    assert.strictEqual(second.suppression.ok, true);
    assert.strictEqual(second.suppression.created, false, 'merged into the existing row');
    assert.strictEqual(second.suppression.id, first.suppression.id);

    const all = await pool.query(`SELECT COUNT(*)::int n FROM profile_suppressions WHERE name_key = 'piersbirchwood'`);
    assert.strictEqual(all.rows[0].n, 1, 'still exactly one row for him');
  });

  test('idempotent against a row scripts/profile-removal.js already wrote', async () => {
    const id = await seed('Beatrix', 'Quillon', 'Québec', 'beatrix.quillon@example.com', null);
    await pool.query(
      `INSERT INTO profile_suppressions (subject_ref, removed_profile_ids, first_name, last_name, name_key, name_key_rev, province_code, emails, requested_at)
       VALUES ('runbook/EXAMPLE-1', '{}', 'Beatrix', 'Quillon', ps_name_key('BeatrixQuillon'), ps_name_key('QuillonBeatrix'), 'QC', ARRAY['beatrix.quillon@example.com'], NOW())`);
    const res = await resolve((await open(id)).dispute.id, 'removed');
    assert.strictEqual(res.suppression.ok, true);
    assert.strictEqual(res.suppression.created, false, 'merged into the runbook row');
    const r = await pool.query(`SELECT removed_profile_ids FROM profile_suppressions WHERE name_key = 'beatrixquillon'`);
    assert.deepStrictEqual(r.rows[0].removed_profile_ids, [id], 'the id is added to the existing row');
  });

  test('an already hard-deleted profile resolves, and says why it could not suppress', async () => {
    const id = await seed('Ghost', 'Gone', 'Ontario', 'ghost@example.ca', null);
    const d = await open(id);
    await pool.query(`DELETE FROM ${TABLE} WHERE id = $1`, [id]);   // the state an unscripted deletion leaves behind

    const res = await resolve(d.dispute.id, 'removed');
    assert.strictEqual(res.profile, null, 'no row left to update');
    assert.deepStrictEqual(res.suppression, { ok: false, reason: 'no_source_row' });
    assert.ok(res.dispute.resolved_at, 'the dispute is still resolved');
    // and it is genuinely still re-importable, which is why the runbook must
    // suppress these by hand instead.
    assert.ok(await registryInsert({ first: 'Ghost', last: 'Gone', full: 'Ghost Gone', province: 'ON' }));
  });

  test('a platform with no suppression list (INV) resolves exactly as before', async () => {
    const id = await seed('Nolist', 'Person', 'Ontario', 'nolist@example.ca', null);
    const d = await open(id);
    await pool.query(`DROP TRIGGER IF EXISTS trg_ps_block_suppressed_cpa ON ${TABLE};`);
    await pool.query(`DROP TABLE profile_suppression_hits; DROP TABLE profile_suppressions;`);
    try {
      const res = await resolve(d.dispute.id, 'removed');
      assert.deepStrictEqual(res.suppression, { ok: false, reason: 'no_suppression_list' });
      assert.ok(res.profile.removed_at, 'the removal itself still commits');
      assert.strictEqual(res.visible, false);
    } finally {
      await pool.query(read('migrations/007-profile-suppressions.sql'));
    }
  });
});
