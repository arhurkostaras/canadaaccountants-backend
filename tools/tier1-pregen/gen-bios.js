// Tier-1b bio-gen pass: generate bios for indexable no-bio profiles so they render a real bio
// instead of the templated summary. Feeds CLEAN inputs to generateBio (deduped name, resolved
// city/province) and post-processes through cleanBio (designation vocab + markdown): the same
// fixed pipeline as the rest of Tier 1. Throttled; callWithRetry handles Anthropic rate limits.
//
// Two-step by design (CLAUDE.md "Generated content": 10-random spot-check before commit;
// "Bulk operation rule": preview before execute):
//
//   1. GENERATE (default, no DB writes):
//        node gen-bios.js --limit 2000 --out /path/pilot.json
//      Selects indexable SPA-tier rows with no stored bio (INDEXABLE_SQL, lowest ids first, the
//      same order gen-db.js --admit-new uses), never claimed rows, generates bios, writes them to
//      the JSON file, and prints 10 RANDOM samples for the human read.
//
//   2. PERSIST (only after Arthur approves the samples):
//        node gen-bios.js --persist-from /path/pilot.json            (preview: counts + 5 rows)
//        node gen-bios.js --persist-from /path/pilot.json --execute  (writes generated_bio)
//      Re-checks every id at write time (still indexable, still no bio, still unclaimed) so
//      nothing that changed since generation is overwritten.
//
// TARGET_IDS_FILE (re-gen mode for a specific id list) is kept; it also refuses claimed rows.
const fs = require('fs');
const { Pool } = require('pg');
const { generateBio } = require('../../services/ai');
const { dedupeName, cleanBio, resolveLocation } = require('./normalize');
const { INDEXABLE_SQL, SPA_TIER_SQL } = require('../../utils/profile-indexability');

const pub = process.env.DATABASE_URL.replace('@postgres.railway.internal:5432', '@turntable.proxy.rlwy.net:13986');
const CONC = 30;
const FALLBACK = 'Your AI bio is being generated';

// Never touch a claimed professional's content (CLAUDE.md "Generated content" rule 1).
const NOT_CLAIMED_SQL = "(claim_status IS DISTINCT FROM 'claimed' AND claimed_by IS NULL)";
const NO_BIO_SQL = "(generated_bio IS NULL OR length(trim(generated_bio)) < 40)";

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  return i > -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : dflt;
}
const has = name => process.argv.includes(name);

// Strip a redundant "{Name} - {designation}" header the model sometimes prepends before "{Name} is a...".
function stripHeader(bio, fullName) {
  if (!bio || !fullName) return bio;
  const i1 = bio.indexOf(fullName);
  if (i1 !== 0 && i1 > 20) return bio;
  const i2 = bio.indexOf(fullName, (i1 < 0 ? 0 : i1) + fullName.length);
  if (i2 > 0 && i2 < 70) return bio.slice(i2).trim();
  return bio;
}

function sampleRandom(arr, n) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a.slice(0, n);
}

async function persist(pool, file) {
  const items = JSON.parse(fs.readFileSync(file, 'utf8')).bios || [];
  const ids = items.map(x => x.id);
  const ok = (await pool.query(
    `SELECT id FROM scraped_cpas WHERE id = ANY($1) AND ${INDEXABLE_SQL} AND ${NO_BIO_SQL} AND ${NOT_CLAIMED_SQL}`,
    [ids])).rows.map(r => r.id);
  const okSet = new Set(ok);
  const writable = items.filter(x => okSet.has(x.id));
  console.log(`file: ${items.length} bios | still eligible now (indexable, no bio, unclaimed): ${writable.length} | skipped: ${items.length - writable.length}`);
  console.log('first 5 rows to write:');
  writable.slice(0, 5).forEach(x => console.log(`  id=${x.id} ${x.name} | ${x.bio.slice(0, 90).replace(/\n/g, ' ')}...`));
  console.log(`SQL per row: UPDATE scraped_cpas SET generated_bio = $1 WHERE id = $2 AND ${NO_BIO_SQL} AND ${NOT_CLAIMED_SQL}`);
  if (!has('--execute')) { console.log('PREVIEW ONLY. Re-run with --execute to write.'); return; }
  let n = 0, fail = 0;
  for (const x of writable) {
    try {
      const r = await pool.query(
        `UPDATE scraped_cpas SET generated_bio = $1 WHERE id = $2 AND ${NO_BIO_SQL} AND ${NOT_CLAIMED_SQL}`,
        [x.bio, x.id]);
      n += r.rowCount;
    } catch (e) { fail++; console.error(`  write failed id=${x.id}: ${e.message}`); }
  }
  console.log(`WRITTEN: ${n} rows | failed: ${fail}`);
}

(async () => {
  const pool = new Pool({ connectionString: pub, ssl: { rejectUnauthorized: false } });
  const persistFrom = arg('--persist-from');
  if (persistFrom) { await persist(pool, persistFrom); await pool.end(); return; }

  const limit = parseInt(arg('--limit', '0'), 10);
  const out = arg('--out', `gen-bios-${new Date().toISOString().slice(0, 10)}.json`);
  let rows;
  if (process.env.TARGET_IDS_FILE) {
    const ids = fs.readFileSync(process.env.TARGET_IDS_FILE, 'utf8').split(/\s+/).filter(Boolean).map(Number);
    rows = (await pool.query(
      `SELECT id, first_name, last_name, firm_name, city, province, designation FROM scraped_cpas
       WHERE id = ANY($1) AND ${NOT_CLAIMED_SQL} ORDER BY id`, [ids])).rows;
    console.log(`re-gen targets (unclaimed): ${rows.length} of ${ids.length}`);
  } else {
    const total = (await pool.query(
      `SELECT COUNT(*)::int n FROM scraped_cpas WHERE ${INDEXABLE_SQL} AND ${SPA_TIER_SQL} AND ${NO_BIO_SQL} AND ${NOT_CLAIMED_SQL}`)).rows[0].n;
    rows = (await pool.query(`
      SELECT id, first_name, last_name, firm_name, city, province, designation
      FROM scraped_cpas
      WHERE ${INDEXABLE_SQL} AND ${SPA_TIER_SQL} AND ${NO_BIO_SQL} AND ${NOT_CLAIMED_SQL}
      ORDER BY id ${limit > 0 ? 'LIMIT ' + limit : ''}`)).rows;
    console.log(`eligible (indexable, SPA tier, no bio, unclaimed): ${total} | selected this run: ${rows.length}`);
  }

  const results = [];
  let skip = 0, fail = 0;
  for (let i = 0; i < rows.length; i += CONC) {
    const batch = rows.slice(i, i + CONC);
    await Promise.all(batch.map(async p => {
      try {
        const fullName = dedupeName(`${p.first_name || ''} ${p.last_name || ''}`.trim());
        const loc = resolveLocation(p.city, p.province);
        // id:null skips generateBio's Layer-2 DB gate (it uses the INTERNAL Railway host, which
        // fails from a local run). The selection above already excludes gated rows via INDEXABLE_SQL.
        const input = { id: null, is_misclassified: false, first_name: fullName, last_name: '', firm_name: p.firm_name, city: loc.city, province: loc.province, designation: p.designation };
        let bio = await generateBio(input, 'accountants', { factual: true });
        bio = cleanBio(bio);
        bio = stripHeader(bio, fullName);
        if (!bio || bio.includes(FALLBACK) || bio.trim().length < 60) { skip++; return; }
        results.push({ id: p.id, name: fullName, firm: p.firm_name, city: loc.city, province: loc.province, designation: p.designation, bio });
      } catch (e) { fail++; console.error(`  gen failed id=${p.id}: ${e.message}`); }
    }));
    if (i % 300 === 0) process.stdout.write(`  ...${i + batch.length}/${rows.length} (generated=${results.length} skip=${skip} fail=${fail})\n`);
  }
  results.sort((a, b) => a.id - b.id);
  fs.writeFileSync(out, JSON.stringify({ generated_at: new Date().toISOString(), count: results.length, bios: results }, null, 2));
  console.log(`DONE (no DB writes): generated=${results.length} | skipped(gen-failed/short)=${skip} | fail=${fail} | file=${out}`);
  // Machine residual check over the WHOLE batch (supplements, never replaces, the human read).
  const checks = {
    gendered_pronoun: /\b(he|she|his|her|him|hers|himself|herself)\b/i,
    praise_word: /\b(elite|trusted|leading|valuable|renowned|dedicated|committed|passionate|highest standards|established presence|strategic|comprehensive)\b/i,
    wrong_cpa_expansion: /certified professional accountant/i,
    markdown_or_header: /^(#|\*\*)|\n#/
  };
  const flagged = {};
  for (const k of Object.keys(checks)) flagged[k] = results.filter(r => checks[k].test(r.bio)).map(r => r.id);
  console.log('\nResidual check across all generated bios:');
  for (const k of Object.keys(flagged)) console.log(`  ${k}: ${flagged[k].length} of ${results.length}${flagged[k].length ? ' (ids: ' + flagged[k].slice(0, 15).join(',') + (flagged[k].length > 15 ? ',...' : '') + ')' : ''}`);
  fs.writeFileSync(out.replace(/\.json$/, '') + '.residuals.json', JSON.stringify(flagged, null, 2));

  console.log('\n===== 10 RANDOM SAMPLES (human spot-check before --persist-from) =====');
  sampleRandom(results, 10).forEach((x, k) => {
    console.log(`\n--- ${k + 1}. id=${x.id} | ${x.name} | ${x.designation} | ${x.firm} | ${x.city}, ${x.province}`);
    console.log(x.bio);
  });
  await pool.end();
})().catch(e => { console.error('FATAL', e.message); process.exit(1); });
