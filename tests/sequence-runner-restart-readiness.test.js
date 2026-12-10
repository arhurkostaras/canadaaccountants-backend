// Restart-readiness checks for services/sequence-runner-v2.js.
// Runs with no database and no installed packages: the runner's own
// dependencies are replaced with small stand-ins before it is loaded.
const { test } = require('node:test');
const assert = require('node:assert');
const path = require('path');

const PLATFORM = 'acc';
const SERVICES = path.join(__dirname, '..', 'services');
const RUNNER = path.join(SERVICES, 'sequence-runner-v2.js');

process.env.UNSUBSCRIBE_SECRET = 'test-secret-at-least-16-chars';
process.env.BACKEND_PUBLIC_URL = 'https://backend.example.test';

const sent = [];
function stub(name, exports) {
  const file = path.join(SERVICES, name + '.js');
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
}
stub('email', { sendEmail: async (payload) => { sent.push(payload); return { success: true, id: 're_test_' + sent.length }; } });
stub('founding-cohort', {
  getState: async () => ({}),
  chooseSubject: ({ subject_a }) => ({ subject: subject_a, variant: 'a' })
});
stub('profile-tags', {});
stub('render-engine', { renderMergeTags: async (s) => s, scanForOrphans: () => [] });
stub('deliverability-gate', { isPlatformPaused: async () => false });

function loadRunner(env = {}) {
  const saved = {};
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; process.env[k] = v; }
  delete require.cache[RUNNER];
  const mod = require(RUNNER);
  for (const k of Object.keys(env)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  return mod;
}

// A fake pool that answers the runner's queries by their text.
function fakePool(recipient, { removed = false, validation = 'valid', usedByOther = false } = {}) {
  const updates = [];
  return {
    updates,
    async query(sql, params) {
      if (/FROM (outreach_unsubscribes|unsubscribes)\b/.test(sql)) return { rows: [] };
      if (/FROM inbound_messages/.test(sql)) return { rows: [] };
      if (/FROM outreach_emails/.test(sql) && /IS DISTINCT FROM/.test(sql)) return { rows: usedByOther ? [{ '?column?': 1 }] : [] };
      if (/FROM outreach_emails/.test(sql) && /SELECT 1/.test(sql)) return { rows: [] };
      if (/FROM email_validations/.test(sql)) return { rows: validation ? [{ status: validation }] : [] };
      if (/SELECT is_suppressed/.test(sql)) return { rows: [{ is_suppressed: removed }] };
      if (/SELECT (claim_status|is_claimed) FROM/.test(sql)) return { rows: [{}] };
      if (/SELECT removed_at, dispute_pending/.test(sql)) return { rows: [removed ? { removed_at: new Date(), dispute_pending: false } : { removed_at: null, dispute_pending: false }] };
      if (/SELECT p\.\*/.test(sql)) {
        // Mirrors COALESCE over RECIPIENT_EMAIL_COLS.
        const cols = loadRunner._cols;
        const resolved = cols.map(c => recipient[c]).find(v => v) || null;
        return { rows: [{ ...recipient, resolved_email: resolved }] };
      }
      if (/FROM friction_matches|FROM founding_cohort_joiners/.test(sql)) return { rows: [{ n: 0 }] };
      if (/FROM email_template/.test(sql)) return { rows: [{ subject_a: 'Hello', subject_b: null, body_text: 'Body', body_html: '<p>Body</p>' }] };
      if (/^\s*UPDATE v2_supply_enrollments/.test(sql)) { updates.push({ sql, params }); return { rows: [] }; }
      if (/^\s*INSERT INTO/.test(sql)) return { rows: [] };
      return { rows: [] };
    }
  };
}

function recipientRow(extra = {}) {
  const base = { id: 7, email: 'pro@published.example', enriched_email: 'guess@apollo.example', first_name: 'Dana', province: 'BC' };
  if (PLATFORM === 'cbe') base.consent_source_url = 'https://directory.example/dana';
  return { ...base, ...extra };
}

const enrollment = (email) => ({ id: 1, recipient_id: 7, recipient_email: email, current_step: 0, platform: PLATFORM });

test('sends only to the published directory address', () => {
  const runner = loadRunner();
  assert.deepStrictEqual(runner._internals.RECIPIENT_EMAIL_COLS, ['email']);
});

test('footer carries a one-click unsubscribe link, the postal code and no HTML entities in plain text', () => {
  const runner = loadRunner();
  delete process.env.CASL_PHYSICAL_ADDRESS;
  const f = runner._internals._appendCASLFooter('Body', '<p>Body</p>', 'https://backend.example.test/api/u/x/y');
  assert.match(f.text, /use this link: https:\/\/backend\.example\.test\/api\/u\/x\/y/);
  assert.match(f.text, /10 business days/);
  assert.match(f.text, /V8W 1L4/);
  assert.ok(!f.text.includes('&amp;'), 'plain text has no &amp;');
  assert.match(f.html, /href="https:\/\/backend\.example\.test\/api\/u\/x\/y"/);
});

test('a send goes to the published address with List-Unsubscribe headers', async () => {
  const runner = loadRunner(); process.env.V2_RUNNER_LAUNCH_READY = 'true';
  loadRunner._cols = runner._internals.RECIPIENT_EMAIL_COLS;
  sent.length = 0;
  const pool = fakePool(recipientRow());
  const out = await runner.processOne(pool, enrollment('pro@published.example'));
  assert.strictEqual(out.decision, 'sent', JSON.stringify(out));
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].to, 'pro@published.example');
  assert.match(sent[0].headers['List-Unsubscribe'], /^<https:\/\/backend\.example\.test\/api\/u\/[^>]+>$/);
  assert.strictEqual(sent[0].headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
});

test('a contact with only an enrichment address is stopped, not sent', async () => {
  const runner = loadRunner(); process.env.V2_RUNNER_LAUNCH_READY = 'true';
  loadRunner._cols = runner._internals.RECIPIENT_EMAIL_COLS;
  sent.length = 0;
  const pool = fakePool(recipientRow({ email: null }));
  const out = await runner.processOne(pool, enrollment('guess@apollo.example'));
  assert.strictEqual(out.decision, 'stopped');
  assert.strictEqual(out.reason, 'no_published_email');
  assert.strictEqual(sent.length, 0);
  assert.ok(pool.updates.some(u => u.params.includes('no_published_email')), 'enrollment closed with the reason');
});

test('a removed, disputed or suppressed profile is stopped', async () => {
  const runner = loadRunner(); process.env.V2_RUNNER_LAUNCH_READY = 'true';
  loadRunner._cols = runner._internals.RECIPIENT_EMAIL_COLS;
  sent.length = 0;
  const out = await runner.processOne(fakePool(recipientRow(), { removed: true }), enrollment('pro@published.example'));
  assert.strictEqual(out.decision, 'stopped');
  assert.strictEqual(out.reason, PLATFORM === 'cbe' ? 'profile_suppressed' : 'profile_removed_or_disputed');
  assert.strictEqual(sent.length, 0);
});

test('nothing sends while V2_RUNNER_LAUNCH_READY is unset', async () => {
  const runner = loadRunner();
  loadRunner._cols = runner._internals.RECIPIENT_EMAIL_COLS;
  sent.length = 0;
  delete process.env.V2_RUNNER_LAUNCH_READY;
  const out = await runner.processOne(fakePool(recipientRow()), enrollment('pro@published.example'));
  assert.strictEqual(out.decision, 'gate_blocked');
  assert.strictEqual(sent.length, 0);
});

test('the v2 schedule stays the default; V2_RUNNER_SEQUENCE selects the three-touch one', () => {
  const v2 = loadRunner();
  assert.strictEqual(v2.SEQUENCE_NAME, v2._internals.V2_SEQUENCE_NAME);
  const v3 = loadRunner({ V2_RUNNER_SEQUENCE: 'supply_v3_3touch' });
  assert.strictEqual(v3.SEQUENCE_NAME, 'supply_v3_3touch');
  assert.deepStrictEqual(v3.SEQUENCE_STEPS.map(s => [s.step, s.delay_days]), [[1, 0], [2, 7], [3, 21]]);
});

test('a banker with no source page on file is stopped (CBE only)', { skip: PLATFORM !== 'cbe' }, async () => {
  const runner = loadRunner(); process.env.V2_RUNNER_LAUNCH_READY = 'true';
  loadRunner._cols = runner._internals.RECIPIENT_EMAIL_COLS;
  sent.length = 0;
  const out = await runner.processOne(fakePool(recipientRow({ consent_source_url: null })), enrollment('pro@published.example'));
  assert.strictEqual(out.decision, 'stopped');
  assert.strictEqual(out.reason, 'no_consent_source_url');
  assert.strictEqual(sent.length, 0);
});

test('with sending off, a contact with no published address is left untouched', async () => {
  const runner = loadRunner();
  loadRunner._cols = runner._internals.RECIPIENT_EMAIL_COLS;
  delete process.env.V2_RUNNER_LAUNCH_READY;
  sent.length = 0;
  const pool = fakePool(recipientRow({ email: null, consent_source_url: null }), { removed: true });
  const out = await runner.processOne(pool, enrollment('guess@apollo.example'));
  assert.strictEqual(out.decision, 'gate_blocked');
  assert.strictEqual(pool.updates.length, 0, 'no enrollment closed, advanced or rescheduled');
  assert.strictEqual(sent.length, 0);
});

test('shared and role inboxes are recognised', () => {
  const { _isSharedInbox } = loadRunner()._internals;
  for (const e of ['info@firm.example', 'Office@firm.example', 'reception2@firm.example', 'admin@x.example']) assert.ok(_isSharedInbox(e), e);
  for (const e of ['dana.lee@firm.example', 'dlee@firm.example', 'infosec.dana@firm.example']) assert.ok(!_isSharedInbox(e), e);
});

test('a shared inbox is stopped, not sent', async () => {
  const runner = loadRunner(); process.env.V2_RUNNER_LAUNCH_READY = 'true';
  loadRunner._cols = runner._internals.RECIPIENT_EMAIL_COLS;
  sent.length = 0;
  const out = await runner.processOne(fakePool(recipientRow({ email: 'info@firm.example' })), enrollment('info@firm.example'));
  assert.strictEqual(out.reason, 'shared_inbox');
  assert.strictEqual(sent.length, 0);
});

test('an address already written to for another listing is stopped', async () => {
  const runner = loadRunner(); process.env.V2_RUNNER_LAUNCH_READY = 'true';
  loadRunner._cols = runner._internals.RECIPIENT_EMAIL_COLS;
  sent.length = 0;
  const out = await runner.processOne(fakePool(recipientRow(), { usedByOther: true }), enrollment('pro@published.example'));
  assert.strictEqual(out.reason, 'duplicate_address');
  assert.strictEqual(sent.length, 0);
});

test('an address that failed ZeroBounce is closed; one not yet checked waits a day', async () => {
  const runner = loadRunner(); process.env.V2_RUNNER_LAUNCH_READY = 'true';
  loadRunner._cols = runner._internals.RECIPIENT_EMAIL_COLS;
  sent.length = 0;
  const bad = await runner.processOne(fakePool(recipientRow(), { validation: 'invalid' }), enrollment('pro@published.example'));
  assert.strictEqual(bad.reason, 'email_validation_invalid');
  const pool = fakePool(recipientRow(), { validation: null });
  const wait = await runner.processOne(pool, enrollment('pro@published.example'));
  assert.strictEqual(wait.decision, 'awaiting_validation');
  assert.ok(pool.updates.some(u => /INTERVAL '1 day'/.test(u.sql)), 'next_send_at pushed back a day');
  assert.strictEqual(sent.length, 0);
});

test('CBE footer gives a way to correct or remove the listing', { skip: PLATFORM !== 'cbe' }, () => {
  const f = loadRunner()._internals._appendCASLFooter('Body', '<p>Body</p>', 'https://backend.example.test/api/u/x/y');
  assert.match(f.text, /correct or remove your listing, email info@canadabusinessexits\.app/);
  assert.match(f.html, /mailto:info@canadabusinessexits\.app/);
});

test('the cohort script enrolls on the ZeroBounce-valid published address and the active sequence', () => {
  const src = require('fs').readFileSync(path.join(__dirname, '..', 'scripts', 'enroll-cohort.js'), 'utf8');
  const sql = src.slice(src.indexOf('const sql = `'), src.indexOf('SELECT * FROM ranked'));
  assert.ok(!/enriched_email/.test(sql), 'no enrichment address in the selection');
  assert.match(sql, /DISTINCT ON \(LOWER\(p\.email\)\)/);
  assert.match(sql, /v\.status = 'valid'/);
  assert.match(sql, /SHARED_INBOX_REGEX/);
  assert.match(src, /V3_SEQUENCE_NAME = 'supply_v3_3touch'/);
  assert.match(src, /process\.env\.V2_RUNNER_SEQUENCE/);
});
