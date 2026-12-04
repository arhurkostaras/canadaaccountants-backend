const Anthropic = require('@anthropic-ai/sdk');
const { Pool } = require('pg');

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

const RETRY_DELAYS = [30000, 60000, 120000]; // 30s, 60s, 120s

// Lazy-initialized dedicated pool for the is_misclassified DB-level gate.
// Belt-and-suspenders: independent of caller-passed flags. See generateBio.
// TODO(v1.3): consolidate this into a shared services/db.js module.
let _aiPool = null;
const { wrapPoolQuery } = require('../utils/db-error-reporter');
// server.js initialises Sentry before anything else loads; here it is only referenced, never initialised.
function _sentry() { try { return require('@sentry/node'); } catch (_) { return null; } }
function _getAiPool() {
  if (!_aiPool) {
    _aiPool = new Pool({
      connectionString: process.env.DATABASE_URL,
      max: 3,
      ssl: process.env.PGSSL === 'true' ? { rejectUnauthorized: false } : undefined
    });
    // Same DB-failure chokepoint as the main pool (utils/db-error-reporter.js).
    wrapPoolQuery(_aiPool, { sentry: process.env.SENTRY_DSN ? _sentry() : null, label: 'pg-ai' });
  }
  return _aiPool;
}

const PLATFORM_TO_TABLE = {
  lawyers: 'scraped_lawyers',
  accountants: 'scraped_cpas',
  investing: 'scraped_advisors'
};

async function callWithRetry(fn) {
  for (let attempt = 0; attempt <= RETRY_DELAYS.length; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const status = err?.status || err?.statusCode || 0;
      const isRetryable = status === 500 || status === 529 || status === 503 || status === 429;
      if (!isRetryable || attempt >= RETRY_DELAYS.length) {
        console.error(`[AI] API error after ${attempt + 1} attempt(s): ${status} ${err.message}`);
        throw err;
      }
      const delay = RETRY_DELAYS[attempt];
      console.warn(`[AI] API returned ${status}, retrying in ${delay / 1000}s (attempt ${attempt + 1}/${RETRY_DELAYS.length})...`);
      await new Promise(r => setTimeout(r, delay));
    }
  }
}

/**
 * Generate a professional bio using Claude Haiku
 *
 * Two-layer gating to refuse generation for misclassified records:
 *
 * Layer 1 (caller-passed): if profile.is_misclassified === true, refuse.
 *
 * Layer 2 (DB-level, belt-and-suspenders): if profile.id is provided and
 * platform maps to a known table, fetch is_misclassified from the DB
 * regardless of what the caller passed. Catches admin endpoints whose
 * SELECT statements don't include the flag column. Fails CLOSED on DB
 * error (returns null) rather than risking generation during a DB outage.
 *
 * ACC's pool came back clean in the 2026-05-11 audit (0 flagged records)
 * but the gate is shipped for symmetry + defense against future
 * contamination.
 */
async function generateBio(profile, platform = 'investing', opts = {}) {
  // Layer 1: caller-passed flag check
  if (profile && profile.is_misclassified === true) {
    console.warn(`[generateBio] REFUSED (caller-flag): id=${profile.id} reason=${profile.misclassified_reason || 'unspecified'} platform=${platform}`);
    return null;
  }

  // Layer 2: independent DB lookup
  const table = PLATFORM_TO_TABLE[platform];
  if (profile && profile.id != null && table) {
    try {
      const r = await _getAiPool().query(
        `SELECT is_misclassified, misclassified_reason FROM ${table} WHERE id = $1`,
        [profile.id]
      );
      if (r.rows[0] && r.rows[0].is_misclassified === true) {
        console.warn(`[generateBio] REFUSED (db-lookup): id=${profile.id} reason=${r.rows[0].misclassified_reason || 'unspecified'} platform=${platform}`);
        return null;
      }
    } catch (err) {
      console.error(`[generateBio] DB-level gate lookup FAILED for id=${profile.id} platform=${platform}: ${err.message} — failing closed`);
      return null;
    }
  }
  const professionMap = {
    investing: { title: 'financial advisor', field: 'financial services', body: 'CIRO' },
    lawyers: { title: 'lawyer', field: 'legal services', body: 'Law Society' },
    accountants: { title: 'CPA', field: 'accounting', body: 'CPA body' }
  };
  const p = professionMap[platform] || professionMap.investing;

  // In-house softening: if the firm is not an accounting practice, this is an in-house accounting role,
  // not a public practice. Frame accordingly so the bio does not oversell them as client-serving.
  const _acctFirm = /CPA|chartered professional account|chartered account|accounting|accountant|bookkeep|\btax\b|MNP|BDO|KPMG|Deloitte|PwC|PricewaterhouseCoopers|Grant Thornton|Ernst|Baker Tilly|\bCrowe\b|\bRSM\b|advisory/i;
  // Eponymous / own-practice carve-out: a "Professional Corporation" or a firm whose name contains the
  // person's surname is their OWN public practice, not an in-house employer -> keep public-practice framing.
  const _nameWords = `${profile.first_name || ''} ${profile.last_name || ''}`.trim().split(/\s+/).filter(Boolean);
  const _surname = _nameWords.length ? _nameWords[_nameWords.length - 1] : '';
  const _ownPractice = profile.firm_name && (
    /professional corporation|\bP\.?C\.?\b|chartered professional/i.test(profile.firm_name) ||
    (_surname.length >= 3 && profile.firm_name.toLowerCase().includes(_surname.toLowerCase()))
  );
  const _inHouse = profile.firm_name && !_acctFirm.test(profile.firm_name) && !_ownPractice;
  const _firmGuidance = _inHouse
    ? `\n\nIMPORTANT: "${profile.firm_name}" is where this person works in an in-house accounting/finance role, NOT a public accounting practice. Do NOT imply they run a general or public practice, "serve clients," or take on client engagements. Describe their in-house accounting work and professional credentials.`
    : '';
  // Factual mode (opts.factual, used by tools/tier1-pregen/gen-bios.js for unclaimed directory
  // pages): the 2026-12-04 spot-check of the warm prompt found guessed pronouns in 7 of 10
  // samples, unsupported praise ("elite", "trusted resource", "established presence") in 6 of 10,
  // and one mis-expanded designation. This prompt states only the record and never a pronoun.
  if (opts.factual) {
    const facts = [
      `Name: ${profile.first_name} ${profile.last_name}`.trim(),
      `Designation: ${profile.designation || 'N/A'}`,
      `Organization: ${profile.firm_name || 'N/A'}`,
      `City: ${profile.city || 'N/A'}`,
      `Province: ${profile.province || 'N/A'}`,
      profile.specializations ? `Practice areas: ${profile.specializations}` : null,
      `Role type: ${_inHouse ? 'in-house accounting/finance role at this organization (not a public accounting practice)' : 'public accounting practice'}`
    ].filter(Boolean).join('\n');
    const factualPrompt = `Write a short factual directory summary (2 short paragraphs, 80 to 120 words) for a Canadian ${p.title} listed on CanadaAccountants.app.

Rules:
- Refer to the person only by full name or surname. Never use he, she, his, her, him, they, them or their for the person.
- Use only the facts in the record below. Do not add services, industries, clients, skills, years of experience, achievements or reputation.
- No praise or marketing words (for example: elite, trusted, leading, valuable, renowned, dedicated, committed, passionate, highest standards, established presence, strategic, comprehensive).
- Designations: CPA = Chartered Professional Accountant; CA = Chartered Accountant; CMA = Certified Management Accountant; CGA = Certified General Accountant. CA, CMA and CGA are legacy designations unified under CPA in 2012-2014.
- Paragraph 1: who the person is, the designation, the organization and the location. If the role type is in-house, describe an in-house accounting or finance role; do not say they serve clients.
- Paragraph 2: a neutral, general explanation of what the person's designation means in Canada (no claims about the person beyond the record).
- No headings, titles, bullet points or markdown. Start directly with the person's name.

Record:
${facts}

Write the summary now:`;
    try {
      const message = await callWithRetry(() =>
        client.messages.create({
          model: 'claude-haiku-4-5-20251001',
          max_tokens: 300,
          messages: [{ role: 'user', content: factualPrompt }]
        })
      );
      return message.content[0].text.trim();
    } catch (err) {
      console.error(`[generateBio] factual bio failed: ${err.message}`);
      return null;
    }
  }

  const prompt = `Write a professional 2-paragraph bio for a Canadian ${p.title}. Use the following details. Do NOT fabricate information not provided. Write in third person. Keep it under 150 words. Professional but warm tone.

Name: ${profile.first_name} ${profile.last_name}
Firm: ${profile.firm_name || 'Independent practice'}
City: ${profile.city || 'N/A'}
Province: ${profile.province || 'N/A'}
Designation: ${profile.designation || 'N/A'}
Specializations: ${profile.specializations || 'General practice'}
Years of Experience: ${profile.years_experience || 'N/A'}${_firmGuidance}

Write the bio now:`;

  try {
    const message = await callWithRetry(() =>
      client.messages.create({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 300,
        messages: [{ role: 'user', content: prompt }]
      })
    );
    return message.content[0].text.trim();
  } catch (err) {
    return 'Your AI bio is being generated — check back in a few minutes.';
  }
}

/**
 * Calculate SEO/profile completeness score (algorithmic, no AI needed)
 */
function calculateSEOScore(profile) {
  const checks = [
    { field: 'bio', label: 'Add a professional bio', weight: 20, has: !!profile.bio },
    { field: 'phone', label: 'Add your phone number', weight: 10, has: !!profile.phone },
    { field: 'specializations', label: 'List your specializations', weight: 15, has: !!(profile.specializations && profile.specializations.length > 0) },
    { field: 'firm_name', label: 'Add your firm name', weight: 10, has: !!profile.firm_name },
    { field: 'designation', label: 'Add your designation/credentials', weight: 10, has: !!profile.designation },
    { field: 'city', label: 'Add your city', weight: 5, has: !!profile.city },
    { field: 'province', label: 'Add your province', weight: 5, has: !!profile.province },
    { field: 'years_experience', label: 'Add years of experience', weight: 10, has: !!profile.years_experience },
    { field: 'claimed', label: 'Claim your profile', weight: 10, has: profile.claim_status === 'claimed' },
    { field: 'subscription', label: 'Subscribe to a plan for priority ranking', weight: 5, has: !!profile.subscription_tier }
  ];

  let score = 0;
  const recommendations = [];

  for (const check of checks) {
    if (check.has) {
      score += check.weight;
    } else {
      recommendations.push({
        field: check.field,
        action: check.label,
        impact: check.weight >= 15 ? 'high' : check.weight >= 10 ? 'medium' : 'low',
        points: check.weight
      });
    }
  }

  // Sort recommendations by impact (highest points first)
  recommendations.sort((a, b) => b.points - a.points);

  let grade;
  if (score >= 90) grade = 'A+';
  else if (score >= 80) grade = 'A';
  else if (score >= 70) grade = 'B+';
  else if (score >= 60) grade = 'B';
  else if (score >= 50) grade = 'C';
  else grade = 'D';

  return { score, grade, recommendations, maxScore: 100 };
}

/**
 * Generate a personalized outreach/announcement email template using Claude Haiku
 */
async function generateOutreachTemplate(profile, platform = 'investing') {
  const platformMap = {
    investing: { name: 'CanadaInvesting.app', title: 'financial advisor', audience: 'clients and prospects' },
    lawyers: { name: 'CanadaLawyers.app', title: 'lawyer', audience: 'clients and referral partners' },
    accountants: { name: 'CanadaAccountants.app', title: 'CPA', audience: 'clients and business contacts' }
  };
  const p = platformMap[platform] || platformMap.investing;

  const prompt = `Write a short, professional email that a Canadian ${p.title} can send to their ${p.audience} announcing that their professional profile is now live on ${p.name}.

Details:
Name: ${profile.first_name} ${profile.last_name}
Firm: ${profile.firm_name || 'Independent practice'}
City: ${profile.city || ''}
Province: ${profile.province || ''}
Specializations: ${profile.specializations || 'General practice'}

Requirements:
- Subject line first (on its own line, prefixed with "Subject: ")
- Keep body under 120 words
- Professional but personal tone
- Mention the profile and what it means for them; never call the profile "verified"
- Include a subtle CTA to view the profile
- Do NOT include placeholder URLs — just say "my profile on ${p.name}"
- Sign off with just the first name

Write the email now:`;

  try {
    const message = await callWithRetry(() =>
      client.messages.create({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 400,
        messages: [{ role: 'user', content: prompt }]
      })
    );

    const text = message.content[0].text.trim();

    // Parse subject from body
    const lines = text.split('\n');
    let subject = '';
    let body = text;
    if (lines[0].toLowerCase().startsWith('subject:')) {
      subject = lines[0].replace(/^subject:\s*/i, '').trim();
      body = lines.slice(1).join('\n').trim();
    }

    return { subject, body };
  } catch (err) {
    return {
      subject: 'My professional profile is now live',
      body: 'Your outreach template is being generated — check back in a few minutes.'
    };
  }
}

module.exports = { generateBio, calculateSEOScore, generateOutreachTemplate };
