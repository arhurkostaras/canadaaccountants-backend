#!/usr/bin/env node
// Read-only ZeroBounce readiness check for CanadaAccountants (acc).
//
// Prints two things and changes nothing:
//   1. The ZeroBounce credit balance (the getcredits call, which is free and
//      does not spend a credit).
//   2. How many published directory addresses could be enrolled under the
//      same rules as scripts/enroll-cohort.js, split by their ZeroBounce state,
//      and how many credits checking the unchecked ones would use
//      (one credit per address).
//
// It never calls ZeroBounce's validate or batch endpoints, never writes to the
// database (every query runs inside a READ ONLY transaction that is rolled
// back), and never prints the API key or the connection string.
//
// Usage (from this repo, on any branch that has this file):
//   railway run --service canadaaccountants-backend -- node scripts/zerobounce-readiness.js
//
// Options:
//   --max-age-days N   A 'valid' result older than N days counts as needing a
//                      recheck. Default 30 (the 30-day cache rule).
//
// Database address: uses ZB_READINESS_DB_URL if set, else DATABASE_PUBLIC_URL,
// else DATABASE_URL. A *.railway.internal address only works inside Railway;
// if you run this from your own computer and see that error, set
// ZB_READINESS_DB_URL to the database's public connection string for this one run.

if (!process.cwd().includes('canadaaccountants-backend')) {
  console.error('refusing to run: cwd does not include "canadaaccountants-backend" — got ' + process.cwd());
  process.exit(2);
}

const https = require('https');
const { Pool } = require('pg');

const RECIPIENT_TABLE = 'scraped_cpas';
const PLATFORM = 'acc';
// Same shared-inbox rule as the runner and the cohort script.
const SHARED_INBOX_REGEX = '^(info|information|admin|administration|office|contact|contactus|reception|frontdesk|hello|hi|mail|email|general|enquiries|enquiry|inquiries|inquiry|support|help|sales|accounts|accounting|billing|invoices|team|staff|careers|jobs|hr|recruiting|noreply|no-reply|donotreply|webmaster|marketing|media|press|service|services|clientservices|intake|firm|law|legal|tax|cpa|advisors|invest|investments|mergers|deals|partners|main|mailbox)[0-9]*@';

function parseArgs() {
  const out = { maxAgeDays: 30 };
  const a = process.argv.slice(2);
  for (let i = 0; i < a.length; i++) {
    if (a[i] === '--max-age-days') out.maxAgeDays = parseInt(a[++i], 10);
  }
  if (!Number.isInteger(out.maxAgeDays) || out.maxAgeDays < 1) {
    console.error('--max-age-days must be a positive whole number');
    process.exit(2);
  }
  return out;
}

function getCredits(apiKey) {
  return new Promise((resolve) => {
    const url = 'https://api.zerobounce.net/v2/getcredits?api_key=' + encodeURIComponent(apiKey);
    const req = https.get(url, { timeout: 15000 }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try {
          const j = JSON.parse(body);
          const n = parseInt(j.Credits, 10);
          if (Number.isNaN(n)) return resolve({ error: 'unexpected response from ZeroBounce' });
          if (n < 0) return resolve({ error: 'ZeroBounce did not accept the API key' });
          resolve({ credits: n });
        } catch (_) {
          resolve({ error: 'unreadable response from ZeroBounce (HTTP ' + res.statusCode + ')' });
        }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ error: 'ZeroBounce did not answer within 15 seconds' }); });
    req.on('error', (e) => resolve({ error: 'could not reach ZeroBounce: ' + e.code }));
  });
}

// Eligible published addresses: the cohort script's rules without the
// "already valid" requirement, so unchecked addresses are counted too.
const COUNT_SQL = `
  WITH eligible AS (
    SELECT DISTINCT LOWER(p.email) AS email
    FROM ${RECIPIENT_TABLE} p
    WHERE p.email IS NOT NULL
      AND COALESCE(p.status, '') NOT IN ('invalid', 'claimed')
      AND COALESCE(p.is_misclassified, FALSE) = FALSE
      AND (p.claim_status IS NULL OR p.claim_status != 'claimed')
      AND p.removed_at IS NULL
      AND COALESCE(p.dispute_pending, FALSE) = FALSE
      AND LOWER(p.email) !~ '${SHARED_INBOX_REGEX}'
      AND LOWER(p.email) NOT IN (SELECT LOWER(email) FROM outreach_unsubscribes)
      AND LOWER(p.email) NOT IN (
        SELECT LOWER(recipient_email) FROM v2_supply_enrollments WHERE platform = '${PLATFORM}'
      )
      AND p.id NOT IN (
        SELECT recipient_id FROM v2_supply_enrollments WHERE platform = '${PLATFORM}'
      )
      AND LOWER(p.email) NOT IN (SELECT LOWER(recipient_email) FROM outreach_emails WHERE recipient_email IS NOT NULL)
  ),
  latest AS (
    SELECT DISTINCT ON (LOWER(email)) LOWER(email) AS email, LOWER(status) AS status, validated_at
    FROM email_validations
    ORDER BY LOWER(email), validated_at DESC NULLS LAST
  )
  SELECT
    COUNT(*)::int AS eligible,
    COUNT(*) FILTER (WHERE l.email IS NULL)::int AS never_checked,
    COUNT(*) FILTER (WHERE l.status = 'valid' AND l.validated_at >= NOW() - make_interval(days => $1::int))::int AS valid_recent,
    COUNT(*) FILTER (WHERE l.status = 'valid' AND (l.validated_at IS NULL OR l.validated_at < NOW() - make_interval(days => $1::int)))::int AS valid_older,
    COUNT(*) FILTER (WHERE l.email IS NOT NULL AND l.status <> 'valid')::int AS not_valid
  FROM eligible e
  LEFT JOIN latest l ON l.email = e.email`;

async function countAddresses(maxAgeDays) {
  const url = process.env.ZB_READINESS_DB_URL || process.env.DATABASE_PUBLIC_URL || process.env.DATABASE_URL;
  if (!url) return { error: 'no database address set (run it with railway run)' };
  const pool = new Pool({ connectionString: url, ssl: { rejectUnauthorized: false }, max: 1 });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN TRANSACTION READ ONLY');
    await client.query("SET LOCAL statement_timeout = '60s'");
    const r = await client.query(COUNT_SQL, [maxAgeDays]);
    return { row: r.rows[0] };
  } catch (e) {
    if (e && e.code === 'ENOTFOUND' && /railway\.internal/.test(String(e.hostname || e.message))) {
      return { error: 'the database address only works inside Railway; set ZB_READINESS_DB_URL to its public connection string for this run' };
    }
    return { error: 'database query failed: ' + (e && e.message ? e.message : e) };
  } finally {
    if (client) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      client.release();
    }
    await pool.end().catch(() => {});
  }
}

async function main() {
  const args = parseArgs();
  console.log(`ZeroBounce readiness: CanadaAccountants (read only, spends no credits)`);
  console.log('');

  let balance = null;
  if (!process.env.ZEROBOUNCE_API_KEY) {
    console.log('Credit balance: ZEROBOUNCE_API_KEY is not set for this service');
  } else {
    const c = await getCredits(process.env.ZEROBOUNCE_API_KEY);
    if (c.error) console.log('Credit balance: could not read (' + c.error + ')');
    else { balance = c.credits; console.log('Credit balance: ' + balance.toLocaleString('en-CA') + ' credits'); }
  }

  const res = await countAddresses(args.maxAgeDays);
  if (res.error) {
    console.log('Addresses: could not count (' + res.error + ')');
    process.exitCode = 1;
    return;
  }
  const r = res.row;
  const fmt = (n) => Number(n).toLocaleString('en-CA');
  console.log('');
  console.log('Published addresses that could be enrolled: ' + fmt(r.eligible));
  console.log(`  valid, checked in the last ${args.maxAgeDays} days: ${fmt(r.valid_recent)}`);
  console.log(`  valid, checked more than ${args.maxAgeDays} days ago: ${fmt(r.valid_older)}`);
  console.log('  checked and not valid (never sent to): ' + fmt(r.not_valid));
  console.log('  never checked: ' + fmt(r.never_checked));
  console.log('');
  const firstCheck = r.never_checked;
  const withRecheck = r.never_checked + r.valid_older;
  console.log('Credits to check the never-checked addresses: ' + fmt(firstCheck));
  console.log(`Credits to also recheck valid results older than ${args.maxAgeDays} days: ` + fmt(withRecheck));
  if (balance !== null) {
    console.log('');
    console.log(balance >= withRecheck
      ? 'The balance covers both.'
      : balance >= firstCheck
        ? 'The balance covers the never-checked addresses but not the rechecks.'
        : 'The balance does not cover the never-checked addresses.');
  }
  console.log('');
  console.log('Nothing was validated, written or sent.');
}

main().catch((e) => {
  console.error('zerobounce-readiness failed: ' + (e && e.message ? e.message : e));
  process.exit(1);
});
