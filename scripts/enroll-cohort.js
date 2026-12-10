#!/usr/bin/env node
// Enroll a cohort of ACC recipients into the supply sequence the runner is set to send (v2 by default, or
// supply_v3_3touch with --sequence or V2_RUNNER_SEQUENCE).
//
// Usage:
//   DATABASE_URL=... node scripts/enroll-cohort.js --limit 200 --send-at "2026-05-11T13:00:00Z"
//
// Args:
//   --limit N            Max recipients to enroll. Required.
//   --send-at <ISO>      next_send_at for all enrolled. Default: NOW().
//   --province <code>    Restrict to province (e.g., ON). Optional.
//   --sequence <name>    supply_v3_3touch or the v2 name. Default: V2_RUNNER_SEQUENCE, else v2.
//   --dry-run            Preview the SELECT only — no INSERT.
//
// Selection criteria:
//   - the published directory address (email) is present and passed
//     ZeroBounce with status 'valid'; enrichment addresses are never used
//   - not a shared or role inbox (info@, office@ ...), one listing per address
//   - not unsubscribed, not claimed, not removed, disputed or suppressed
//   - never enrolled on this platform before, in either sequence, and the
//     address has never been sent to before
//
// Stagger logic:
//   All enrolled rows share the same next_send_at. The runner picks up 50 per
//   5-min cycle, so sends ramp at ~600/hour. For larger cohorts (>1000), this
//   spreads sends across the day naturally.

// Guard: refuse to run if cwd does not look like this backend's repo (catches cd-missing footgun).
if (!process.cwd().includes('canadaaccountants-backend')) {
  console.error('refusing to run: cwd does not include \"canadaaccountants-backend\" — got ' + process.cwd());
  process.exit(2);
}

const { Pool } = require('pg');
const path = require('path');

const PLATFORM = 'acc';
const V2_SEQUENCE_NAME = 'supply_v2_7touch';
const V3_SEQUENCE_NAME = 'supply_v3_3touch';
// Enroll into the same sequence the runner sends. --sequence overrides
// V2_RUNNER_SEQUENCE; anything other than the v3 name means the v2 sequence.
function chooseSequence(arg) {
  const want = arg || process.env.V2_RUNNER_SEQUENCE || V2_SEQUENCE_NAME;
  if (want !== V2_SEQUENCE_NAME && want !== V3_SEQUENCE_NAME) {
    console.error(`--sequence must be ${V2_SEQUENCE_NAME} or ${V3_SEQUENCE_NAME}`);
    process.exit(2);
  }
  return want;
}
// Local parts of shared or role inboxes; never enrolled (mirrors the runner).
const SHARED_INBOX_REGEX = '^(info|information|admin|administration|office|contact|contactus|reception|frontdesk|hello|hi|mail|email|general|enquiries|enquiry|inquiries|inquiry|support|help|sales|accounts|accounting|billing|invoices|team|staff|careers|jobs|hr|recruiting|noreply|no-reply|donotreply|webmaster|marketing|media|press|service|services|clientservices|intake|firm|law|legal|tax|cpa|advisors|invest|investments|mergers|deals|partners|main|mailbox)[0-9]*@';
const RECIPIENT_TABLE = 'scraped_cpas';

function parseArgs() {
  const args = process.argv.slice(2);
  const out = { dryRun: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--limit') out.limit = parseInt(args[++i], 10);
    else if (a === '--send-at') out.sendAt = args[++i];
    else if (a === '--province') out.province = args[++i];
    else if (a === '--sequence') out.sequence = args[++i];
    else if (a === '--dry-run') out.dryRun = true;
  }
  if (!out.limit || out.limit < 1) {
    console.error('--limit N (positive integer) required');
    process.exit(2);
  }
  if (out.sendAt && isNaN(Date.parse(out.sendAt))) {
    console.error('--send-at must be a valid ISO 8601 timestamp');
    process.exit(2);
  }
  return out;
}

async function main() {
  const args = parseArgs();
  const SEQUENCE_NAME = chooseSequence(args.sequence);
  console.log(`Sequence: ${SEQUENCE_NAME}`);
  if (!process.env.DATABASE_URL) { console.error('DATABASE_URL required'); process.exit(2); }
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
  try {
    const provinceFilter = args.province ? `AND p.province = $${2}` : '';
    const params = args.province ? [args.limit, args.province] : [args.limit];
    // Published-address rule: select and send on the address the directory
    // published (p.email), never on an enrichment guess. That address must
    // have passed ZeroBounce ('valid' only); unvalidated addresses are left
    // out until they are validated. Shared inboxes are left out, and
    // DISTINCT ON keeps one listing per address. Anyone already enrolled on
    // this platform, in either sequence, is skipped.
    const sql = `
      WITH ranked AS (
        SELECT DISTINCT ON (LOWER(p.email))
          p.id, p.first_name, p.province, p.email
        FROM ${RECIPIENT_TABLE} p
        JOIN email_validations v ON LOWER(v.email) = LOWER(p.email)
        WHERE p.email IS NOT NULL
          AND COALESCE(p.status, '') NOT IN ('invalid', 'claimed')
          AND COALESCE(p.is_misclassified, FALSE) = FALSE
          AND (p.claim_status IS NULL OR p.claim_status != 'claimed')
          AND p.removed_at IS NULL
          AND COALESCE(p.dispute_pending, FALSE) = FALSE
          AND v.status = 'valid'
          AND LOWER(p.email) !~ '${SHARED_INBOX_REGEX}'
          AND LOWER(p.email) NOT IN (SELECT LOWER(email) FROM outreach_unsubscribes)
          AND LOWER(p.email) NOT IN (
            SELECT LOWER(recipient_email) FROM v2_supply_enrollments WHERE platform = '${PLATFORM}'
          )
          AND p.id NOT IN (
            SELECT recipient_id FROM v2_supply_enrollments WHERE platform = '${PLATFORM}'
          )
          AND LOWER(p.email) NOT IN (SELECT LOWER(recipient_email) FROM outreach_emails WHERE recipient_email IS NOT NULL)
          ${provinceFilter}
        ORDER BY LOWER(p.email), p.id ASC
      )
      SELECT * FROM ranked ORDER BY id ASC LIMIT $1`;
    const candidates = await pool.query(sql, params);
    console.log(`Selected ${candidates.rows.length} candidate recipients (limit=${args.limit}${args.province ? `, province=${args.province}` : ''})`);
    if (candidates.rows.length === 0) {
      console.log('No candidates found. Exiting.');
      return;
    }
    console.log(`Sample (first 3):`);
    for (const r of candidates.rows.slice(0, 3)) {
      console.log(`  id=${r.id} ${r.first_name || '(no name)'} ${r.province || '(no prov)'} ${r.email}`);
    }
    if (args.dryRun) {
      console.log(`\nDRY RUN — no inserts. Run without --dry-run to enroll.`);
      return;
    }
    const sendAt = args.sendAt ? new Date(args.sendAt).toISOString() : new Date().toISOString();
    console.log(`\nEnrolling ${candidates.rows.length} recipients with next_send_at = ${sendAt}...`);
    let enrolled = 0, duplicates = 0, errored = 0;
    for (const r of candidates.rows) {
      try {
        const ab = r.id % 2 === 0 ? 'a' : 'b';
        const ins = await pool.query(
          `INSERT INTO v2_supply_enrollments
             (recipient_id, recipient_email, platform, sequence_name, current_step, next_send_at, ab_cohort)
           VALUES ($1, $2, $3, $4, 0, $5, $6)
           ON CONFLICT (recipient_id, platform, sequence_name) DO NOTHING
           RETURNING id`,
          [r.id, r.email, PLATFORM, SEQUENCE_NAME, sendAt, ab]
        );
        if (ins.rowCount === 0) duplicates++; else enrolled++;
      } catch (err) {
        console.error(`enroll ${r.id} failed: ${err.message}`);
        errored++;
      }
    }
    console.log(`\nEnrolled: ${enrolled}  Duplicates: ${duplicates}  Errors: ${errored}`);
    console.log(`First touch fires at: ${sendAt}`);
    console.log(`Sends ramp at ~50/5-min = 600/hour. Cohort will complete Touch 1 in ~${Math.ceil(enrolled / 600)} hour(s).`);
  } finally {
    await pool.end();
  }
}

main().catch(err => { console.error('FATAL:', err); process.exit(1); });
