// v2 supply-side sequence runner (Section 4.4 of campaign brief v1.7).
//
// Drives the 7-touch (or 6-touch for CBE) cold outreach sequence. Reads
// templates from email_template (Section 4.7), applies merge tags via
// founding-cohort.js (Section 4.3), enforces stop conditions (Section 2.2),
// advances state per recipient.
//
// LAW: 7 touches at Day 0, 7, 14, 21, 28, 42, 56 (skip 35 per Section 2.1).
//
// Restart-readiness changes (Dec 2026, review branch):
//   - sends only to the published directory address, never an enrichment guess
//   - one-click List-Unsubscribe headers and an unsubscribe link in the footer
//   - stops on removed or disputed profiles
//   - the launch gate runs first: with V2_RUNNER_LAUNCH_READY unset the runner
//     closes, advances or reschedules nothing
//   - never sends to a shared or role inbox, to an address already written to
//     for another listing, or to an address that has not passed ZeroBounce
//   - V2_RUNNER_SEQUENCE=supply_v3_3touch selects the three-touch schedule
//     (days 0, 7, 21); unset keeps the original v2 schedule
//
// Scheduling: server.js runs `runOnce` every 5 minutes. Nothing is sent, and
// no enrollment is touched, unless V2_RUNNER_LAUNCH_READY=true and the
// deliverability gate has not paused the platform.

const { sendEmail } = require('./email');
const foundingCohort = require('./founding-cohort');
const unsubscribeToken = require('./unsubscribe-token');
const profileTags = require('./profile-tags');
const renderEngine = require('./render-engine');

const PLATFORM = 'acc';
const V2_SEQUENCE_NAME = 'supply_v2_7touch';
const V3_SEQUENCE_NAME = 'supply_v3_3touch';
// Unset (the default) keeps the original v2 schedule, so this branch changes
// nothing about which emails go out until V2_RUNNER_SEQUENCE is set.
const SEQUENCE_NAME = process.env.V2_RUNNER_SEQUENCE === V3_SEQUENCE_NAME ? V3_SEQUENCE_NAME : V2_SEQUENCE_NAME;
const RECIPIENT_TABLE = 'scraped_cpas';
// Published-address rule (CASL implied consent, s.10(9)(b)): send only to the
// address the professional published in the directory (`email`), never to an
// enrichment guess (`enriched_email`). inbound-classifier.js still matches
// replies from both columns, so replies and unsubscribes keep being honoured.
const RECIPIENT_EMAIL_COLS = ['email'];
const UNSUBSCRIBE_TABLE = 'outreach_unsubscribes';

// Section 2.1: Day offsets 0, 7, 14, 21, 28, 42, 56 (skip 35).
// step_number is 1-indexed touch number (Touch 1 = step 1).
const V2_STEPS = [
  { step: 1, delay_days: 0,  touch_label: 'Touch 1' },
  { step: 2, delay_days: 7,  touch_label: 'Touch 2' },
  { step: 3, delay_days: 14, touch_label: 'Touch 3' },
  { step: 4, delay_days: 21, touch_label: 'Touch 4' },
  { step: 5, delay_days: 28, touch_label: 'Touch 5' },
  { step: 6, delay_days: 42, touch_label: 'Touch 6' },
  { step: 7, delay_days: 56, touch_label: 'Touch 7' }
];

// supply_v3_3touch (templates/supply_v3_3touch.json in the ACC repo): days 0, 7, 21.
const V3_STEPS = [
  { step: 1, delay_days: 0,  touch_label: 'Touch 1' },
  { step: 2, delay_days: 7,  touch_label: 'Touch 2' },
  { step: 3, delay_days: 21, touch_label: 'Touch 3' }
];

const SEQUENCE_STEPS = SEQUENCE_NAME === V3_SEQUENCE_NAME ? V3_STEPS : V2_STEPS;

// Section 8.1 launch checklist gates — runner refuses to send while any are open.
function _isReadyToLaunch() {
  // Defaults to false until the launch checklist sets V2_RUNNER_LAUNCH_READY=true.
  return process.env.V2_RUNNER_LAUNCH_READY === 'true';
}

function _coalesceEmailExpr(alias) {
  return `COALESCE(${RECIPIENT_EMAIL_COLS.map(c => `${alias}.${c}`).join(', ')})`;
}

// Stop conditions per Section 2.2: unsubscribed, bounced, paid, replied,
// claimed, complained. Returns the exit_reason if any is true, else null.
async function _checkStopConditions(pool, recipientEmail, recipientId) {
  const lower = (recipientEmail || '').toLowerCase().trim();
  if (!lower) return 'no_email';

  // Unsubscribed
  const u = await pool.query(`SELECT 1 FROM ${UNSUBSCRIBE_TABLE} WHERE LOWER(email) = $1 LIMIT 1`, [lower]);
  if (u.rows.length > 0) return 'unsubscribed';

  // Replied (any inbound message from this address)
  const r = await pool.query(`SELECT 1 FROM inbound_messages WHERE LOWER(from_email) = $1 LIMIT 1`, [lower]);
  if (r.rows.length > 0) return 'replied';

  // Hard bounce or complaint flagged on the recipient's profile via outreach_emails
  // (existing send-tracking table).
  try {
    const b = await pool.query(
      `SELECT 1 FROM outreach_emails
       WHERE LOWER(recipient_email) = $1 AND status IN ('bounced', 'complained')
       LIMIT 1`,
      [lower]
    );
    if (b.rows.length > 0) return 'bounced_or_complained';
  } catch (_) { /* outreach_emails may not exist; non-fatal */ }

  // Claimed — check scraped_lawyers.claim_status
  try {
    const c = await pool.query(
      `SELECT claim_status FROM ${RECIPIENT_TABLE} WHERE id = $1 LIMIT 1`,
      [recipientId]
    );
    if (c.rows[0]?.claim_status === 'claimed') return 'claimed';
  } catch (_) { /* claim_status may not exist on all backends; non-fatal */ }

  // Removed or disputed profile: never keep writing to someone who asked to be
  // taken down or has an open correction request.
  try {
    const d = await pool.query(
      `SELECT removed_at, dispute_pending FROM ${RECIPIENT_TABLE} WHERE id = $1 LIMIT 1`,
      [recipientId]
    );
    const row = d.rows[0];
    if (row && (row.removed_at || row.dispute_pending === true)) return 'profile_removed_or_disputed';
  } catch (_) { /* columns may not exist on every backend; non-fatal */ }

  return null;
}

// Touch 2 + Touch 5 conditional ship logic (Section 4.4). Returns 'default' or 'lite'.
async function _resolveVariant(pool, stepNumber) {
  // The Touch 2 / Touch 5 Lite logic belongs to the v2 schedule only.
  if (SEQUENCE_NAME !== V2_SEQUENCE_NAME) return 'default';
  if (stepNumber === 2) {
    // LAW: ships full Touch 2 if friction_matches has ≥3 entries in past 7 days
    try {
      const r = await pool.query(
        `SELECT COUNT(*)::int AS n FROM friction_matches WHERE created_at > NOW() - INTERVAL '7 days'`
      );
      return (r.rows[0]?.n || 0) >= 3 ? 'default' : 'lite';
    } catch (_) {
      return 'lite'; // friction_matches missing — fall through to Lite
    }
  }
  if (stepNumber === 5) {
    // Touch 5 ships only if founding_cohort_joiners ≥3 in past 7 days AND friction_matches ≥1 in past 7 days
    try {
      const j = await pool.query(
        `SELECT COUNT(*)::int AS n FROM founding_cohort_joiners
         WHERE platform = $1 AND joined_at > NOW() - INTERVAL '7 days'`,
        [PLATFORM]
      );
      const f = await pool.query(
        `SELECT COUNT(*)::int AS n FROM friction_matches WHERE created_at > NOW() - INTERVAL '7 days'`
      );
      const okJ = (j.rows[0]?.n || 0) >= 3;
      const okF = (f.rows[0]?.n || 0) >= 1;
      return (okJ && okF) ? 'default' : 'lite';
    } catch (_) {
      return 'lite';
    }
  }
  return 'default';
}

async function _loadTemplate(pool, stepNumber, variant) {
  const r = await pool.query(
    `SELECT subject_a, subject_b, body_text, body_html
     FROM email_template
     WHERE platform = $1 AND sequence = $2 AND touch_number = $3 AND variant = $4
     LIMIT 1`,
    [PLATFORM, SEQUENCE_NAME, stepNumber, variant]
  );
  return r.rows[0] || null;
}

function _appendCASLFooter(text, html, unsubscribeUrl) {
  // CASL s.6(2): sender name and a valid mailing address, plus an unsubscribe
  // mechanism honoured within 10 business days. The fallback address carries
  // the postal code; set CASL_PHYSICAL_ADDRESS to override it.
  const addr = process.env.CASL_PHYSICAL_ADDRESS || '1012-728 Yates Street, Victoria, BC V8W 1L4, Canada';
  const unsubText = unsubscribeUrl
    ? `To unsubscribe, use this link: ${unsubscribeUrl} or reply with the word "unsubscribe". Either way you will be removed within 10 business days.`
    : `To unsubscribe: reply with the word "unsubscribe" and I will remove you within 10 business days.`;
  const unsubHtml = unsubscribeUrl
    ? `To unsubscribe, <a href="${unsubscribeUrl}" style="color:#777;">use this link</a> or reply with the word "unsubscribe". Either way you will be removed within 10 business days.`
    : `To unsubscribe: reply with the word "unsubscribe" and I will remove you within 10 business days.`;
  const footer = `\n\n---\nYou are receiving this because your business contact information is publicly listed in CPA Canada provincial directories. ${unsubText} Sender: Arthur Kostaras, ${addr}.`;
  const htmlFooter = `<div style="margin-top:24px;padding:16px;background:#f5f5f5;color:#777;font-size:11px;line-height:1.5;font-family:Arial,sans-serif;">You are receiving this because your business contact information is publicly listed in CPA Canada provincial directories. ${unsubHtml} Sender: Arthur Kostaras, ${addr}.</div>`;
  return {
    text: (text || '') + footer,
    html: (html || '') + htmlFooter
  };
}

async function renderTouch(pool, enrollment, stepNumber) {
  // Look up recipient profile (for merge tags + addressing)
  const emailExpr = _coalesceEmailExpr('p');
  const r = await pool.query(
    `SELECT p.*, ${emailExpr} AS resolved_email
     FROM ${RECIPIENT_TABLE} p WHERE p.id = $1 LIMIT 1`,
    [enrollment.recipient_id]
  );
  if (r.rows.length === 0) {
    return { ok: false, reason: 'recipient row missing' };
  }
  const recipient = r.rows[0];

  // Published-address rule: no published directory address, no send.
  if (!recipient.resolved_email) {
    return { ok: false, reason: 'no_published_email' };
  }

  // Resolve variant for Touch 2/5 conditional ship
  const variant = await _resolveVariant(pool, stepNumber);
  let template = await _loadTemplate(pool, stepNumber, variant);
  if (!template && variant !== 'default') {
    // Fallback to default if Lite variant not loaded
    template = await _loadTemplate(pool, stepNumber, 'default');
  }
  if (!template) {
    return { ok: false, reason: `no template for step ${stepNumber} variant ${variant}` };
  }

  // Build render context for unified renderer (services/render-engine.js).
  // All substitution flows through renderMergeTags so subject and body share
  // identical handler chains. Strict mode throws RenderOrphanError if any
  // {{...}} tag remains after substitution.
  const state = await foundingCohort.getState(pool);
  const ctx = {
    state,
    recipient,
    unsubscribeEmail: recipient.resolved_email,
    profileId: recipient.id   // fills {{dispute_url}} in the shared footer
  };

  const subjChoice = foundingCohort.chooseSubject({
    subject_a: template.subject_a,
    subject_b: template.subject_b,
    state
  });

  let subject, bodyText, bodyHtml;
  try {
    const label = (field) => `${field} T${stepNumber}/${variant} enr=${enrollment.id}`;
    subject  = await renderEngine.renderMergeTags(subjChoice.subject, ctx, { contextLabel: label('subject') });
    bodyText = await renderEngine.renderMergeTags(template.body_text, ctx, { contextLabel: label('body_text') });
    bodyHtml = await renderEngine.renderMergeTags(template.body_html, ctx, { contextLabel: label('body_html') });
  } catch (err) {
    if (err && err.name === 'RenderOrphanError') {
      return { ok: false, reason: `render_orphan_tag: ${err.orphans.join(',')}`, orphans: err.orphans };
    }
    throw err;
  }

  const unsubscribeUrl = unsubscribeToken.makeUrl(recipient.resolved_email);
  const footed = _appendCASLFooter(bodyText, bodyHtml, unsubscribeUrl);

  return {
    ok: true,
    recipient_email: recipient.resolved_email,
    subject,
    ab_variant: subjChoice.variant,
    text: footed.text,
    html: footed.html,
    unsubscribe_url: unsubscribeUrl,
    variant_used: variant
  };
}

async function _send(rendered) {
  // Defense-in-depth: scan for any unresolved {{...}} before hitting Resend.
  // The renderer should already have thrown on orphans (strict mode), but
  // this catches the case where strict mode was disabled upstream by mistake.
  const orphans = renderEngine.scanForOrphans(rendered);
  if (orphans.length > 0) {
    const err = new Error(`render_orphan_at_send: ${orphans.join(', ')}`);
    err.code = 'RENDER_ORPHAN_AT_SEND';
    err.orphans = orphans;
    throw err;
  }
  // Route through V1's shared sendEmail writer (services/email.js). Single
  // writer for all Resend send operations; sendEmail correctly handles both
  // {data,error} branches and hard-fails on success-without-id (2026-05-13
  // orphan-send fix). Throwing here causes the caller's existing catch in
  // processOne to return {decision: 'send_failed'} WITHOUT inserting an
  // outreach_emails row — preventing future orphans.
  if (!rendered.unsubscribe_url) {
    const err = new Error('no unsubscribe URL: refusing to send without one-click unsubscribe');
    err.code = 'NO_UNSUBSCRIBE_URL';
    throw err;
  }
  const result = await sendEmail({
    from: process.env.FROM_EMAIL || 'noreply@canadaaccountants.app',
    to: rendered.recipient_email,
    replyTo: 'arthur@canadaaccountants.app',
    subject: rendered.subject,
    text: rendered.text,
    html: rendered.html,
    // RFC 8058 one-click unsubscribe (Gmail and Yahoo bulk-sender rules).
    // POST /api/u/:e/:s already records the unsubscribe.
    headers: {
      'List-Unsubscribe': `<${rendered.unsubscribe_url}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click'
    }
  });
  if (!result.success) {
    const err = new Error(`Resend send failed: ${result.reason}${result.error ? ' :: ' + (typeof result.error === 'string' ? result.error : JSON.stringify(result.error)).slice(0,200) : ''}`);
    err.code = 'RESEND_SEND_ERROR';
    err.sendResult = result;
    throw err;
  }
  return result.id;
}

async function _advanceState(pool, enrollment, sentResendId) {
  // Find current step's index in the array, advance to next array entry.
  // Uses array order (not step number arithmetic) so CBE's gap at step 3 is handled.
  const currentIdx = SEQUENCE_STEPS.findIndex(s => s.step === enrollment.current_step + 1);
  const completedStep = SEQUENCE_STEPS[currentIdx].step;
  const nextStep = SEQUENCE_STEPS[currentIdx + 1];
  const nextSendAtBase = SEQUENCE_STEPS.find(s => s.step === completedStep)?.delay_days ?? 0;
  const nextDelay = nextStep ? (nextStep.delay_days - nextSendAtBase) : 0;
  const nextSendAt = nextStep ? new Date(Date.now() + nextDelay * 86400 * 1000) : null;
  const isComplete = !nextStep;
  await pool.query(
    `UPDATE v2_supply_enrollments
     SET current_step = $1, next_send_at = $2, last_touch_sent_at = NOW(),
         last_touch_resend_id = $3,
         completed_at = CASE WHEN $4 THEN NOW() ELSE completed_at END,
         exit_reason = CASE WHEN $4 THEN 'completed' ELSE exit_reason END
     WHERE id = $5`,
    [completedStep, nextSendAt, sentResendId, isComplete, enrollment.id]
  );
}

async function _completeWithReason(pool, enrollment, reason) {
  await pool.query(
    `UPDATE v2_supply_enrollments
     SET completed_at = NOW(), exit_reason = $1
     WHERE id = $2`,
    [reason, enrollment.id]
  );
}

// Local parts that belong to a firm's shared or role inbox, not a person.
const SHARED_INBOX_LOCAL_PARTS = new Set([
  'info', 'information', 'admin', 'administration', 'office', 'contact', 'contactus',
  'reception', 'frontdesk', 'hello', 'hi', 'mail', 'email', 'general', 'enquiries',
  'enquiry', 'inquiries', 'inquiry', 'support', 'help', 'sales', 'accounts',
  'accounting', 'billing', 'invoices', 'team', 'staff', 'careers', 'jobs', 'hr',
  'recruiting', 'noreply', 'no-reply', 'donotreply', 'webmaster', 'marketing',
  'media', 'press', 'service', 'services', 'clientservices', 'intake', 'firm',
  'law', 'legal', 'tax', 'cpa', 'advisors', 'invest', 'investments', 'mergers',
  'deals', 'partners', 'main', 'mailbox'
]);

function _isSharedInbox(email) {
  const local = String(email || '').toLowerCase().trim().split('@')[0] || '';
  const base = local.replace(/[0-9]+$/, '');
  return SHARED_INBOX_LOCAL_PARTS.has(local) || SHARED_INBOX_LOCAL_PARTS.has(base);
}

async function _addressUsedByAnotherRecipient(pool, email, recipientId) {
  try {
    const r = await pool.query(
      `SELECT 1 FROM outreach_emails
       WHERE LOWER(recipient_email) = $1 AND recipient_id IS DISTINCT FROM $2
       LIMIT 1`,
      [String(email || '').toLowerCase().trim(), recipientId]
    );
    return r.rows.length > 0;
  } catch (_) {
    return false; // outreach_emails may not exist; the per-recipient checks still apply
  }
}

async function _validationStatus(pool, email) {
  try {
    const r = await pool.query(
      `SELECT status FROM email_validations WHERE LOWER(email) = $1 LIMIT 1`,
      [String(email || '').toLowerCase().trim()]
    );
    return r.rows[0] ? String(r.rows[0].status || 'unknown').toLowerCase() : null;
  } catch (_) {
    return null;
  }
}

async function _deferOneDay(pool, enrollment) {
  await pool.query(
    `UPDATE v2_supply_enrollments SET next_send_at = NOW() + INTERVAL '1 day' WHERE id = $1`,
    [enrollment.id]
  );
}

async function processOne(pool, enrollment) {
  // Launch gate first. While V2_RUNNER_LAUNCH_READY is not 'true' the runner
  // changes nothing: no enrollment is closed, advanced or rescheduled, so
  // deploying this code with sending off leaves the queue exactly as it is.
  if (!_isReadyToLaunch()) {
    return { decision: 'gate_blocked', reason: 'V2_RUNNER_LAUNCH_READY!=true' };
  }
  const stopReason = await _checkStopConditions(pool, enrollment.recipient_email, enrollment.recipient_id);
  if (stopReason) {
    await _completeWithReason(pool, enrollment, stopReason);
    return { decision: 'stopped', reason: stopReason };
  }
  const stepNumber = enrollment.current_step + 1;
  const rendered = await renderTouch(pool, enrollment, stepNumber);
  if (!rendered.ok) {
    if (rendered.reason === 'no_published_email' || rendered.reason === 'no_consent_source_url') {
      await _completeWithReason(pool, enrollment, rendered.reason);
      return { decision: 'stopped', reason: rendered.reason };
    }
    // Orphan-tag render failures halt the enrollment to prevent infinite
    // retry loops. Template fix + manual re-open required.
    if (rendered.reason && rendered.reason.startsWith('render_orphan_tag')) {
      await _completeWithReason(pool, enrollment, rendered.reason);
      return { decision: 'render_orphan_halted', reason: rendered.reason };
    }
    return { decision: 'render_failed', reason: rendered.reason };
  }
  // Enrollments made before the published-address rule may hold an enrichment
  // address. Run the stop checks again against the address we will send to.
  const sendTo = (rendered.recipient_email || '').toLowerCase().trim();
  if (sendTo !== (enrollment.recipient_email || '').toLowerCase().trim()) {
    const stop2 = await _checkStopConditions(pool, rendered.recipient_email, enrollment.recipient_id);
    if (stop2) {
      await _completeWithReason(pool, enrollment, stop2);
      return { decision: 'stopped', reason: stop2 };
    }
  }
  // Shared or role inboxes (info@, office@ ...) reach a whole firm, not the
  // person listed, and several listings can share one. Never send to them.
  if (_isSharedInbox(sendTo)) {
    await _completeWithReason(pool, enrollment, 'shared_inbox');
    return { decision: 'stopped', reason: 'shared_inbox' };
  }
  // One address, one person: if this address has already been written to
  // for a different listing, stop rather than send a second copy.
  if (await _addressUsedByAnotherRecipient(pool, sendTo, enrollment.recipient_id)) {
    await _completeWithReason(pool, enrollment, 'duplicate_address');
    return { decision: 'stopped', reason: 'duplicate_address' };
  }
  // The published address must have passed ZeroBounce. Known-bad results
  // close the enrollment; an address not yet validated waits a day.
  const validation = await _validationStatus(pool, sendTo);
  if (validation && validation !== 'valid') {
    await _completeWithReason(pool, enrollment, `email_validation_${validation}`);
    return { decision: 'stopped', reason: `email_validation_${validation}` };
  }
  if (!validation) {
    await _deferOneDay(pool, enrollment);
    return { decision: 'awaiting_validation', reason: 'published_email_not_validated' };
  }
  let resendId;
  try {
    resendId = await _send(rendered);
  } catch (sendErr) {
    if (sendErr && sendErr.code === 'RENDER_ORPHAN_AT_SEND') {
      console.error(`[SequenceRunnerV2] BLOCKED orphan-tag send for enrollment ${enrollment.id}: ${sendErr.message}`);
      await _completeWithReason(pool, enrollment, `render_orphan_at_send: ${sendErr.orphans?.join(',') || ''}`);
      return { decision: 'render_orphan_halted', reason: sendErr.message };
    }
    console.error(`[SequenceRunnerV2] send failed for enrollment ${enrollment.id}:`, sendErr.message);
    return { decision: 'send_failed', reason: sendErr.message };
  }
  // Log the send to outreach_emails so the existing Resend webhook handler
  // (lookup by resend_email_id) can update delivered_at/bounced_at/etc as
  // events arrive. Without this row, all webhook events for v2 sends would
  // be silently dropped and the deliverability gate would be blind.
  try {
    await pool.query(
      `INSERT INTO outreach_emails
         (campaign_id, recipient_type, recipient_id, recipient_email, resend_email_id, status, sent_at, queued_at, sequence_number)
       VALUES (NULL, 'cpa', $1, $2, $3, 'sent', NOW(), NOW(), $4)`,
      [enrollment.recipient_id, rendered.recipient_email, resendId, stepNumber]
    );
  } catch (logErr) {
    console.error(`[SequenceRunnerV2] outreach_emails INSERT failed for enrollment ${enrollment.id}:`, logErr.message);
  }
  await _advanceState(pool, enrollment, resendId);
  return { decision: 'sent', resend_id: resendId, step: stepNumber };
}

async function runOnce(pool) {
  const startedAt = new Date();
  // Honor deliverability-gate auto-pause: if the gate has paused this platform's
  // sequence (Section 4.5 — complaint > 0.3% or bounce > 2% over 24h window),
  // skip this run entirely. Manual unpause is required.
  try {
    const deliverabilityGate = require('./deliverability-gate');
    if (await deliverabilityGate.isPlatformPaused(pool)) {
      console.log(`[SequenceRunnerV2] ${startedAt.toISOString()}: skipped — platform paused by deliverability gate`);
      return { due: 0, sent: 0, gated: 0, stopped: 0, failed: 0, paused: true };
    }
  } catch (err) {
    console.error('[SequenceRunnerV2] gate check failed (proceeding):', err.message);
  }
  const r = await pool.query(
    `SELECT * FROM v2_supply_enrollments
     WHERE platform = $1 AND sequence_name = $2 AND completed_at IS NULL
       AND next_send_at IS NOT NULL AND next_send_at <= NOW()
     ORDER BY next_send_at ASC
     LIMIT 50`,
    [PLATFORM, SEQUENCE_NAME]
  );
  let sent = 0, gated = 0, stopped = 0, failed = 0;
  for (const enrollment of r.rows) {
    try {
      const result = await processOne(pool, enrollment);
      switch (result.decision) {
        case 'sent': sent++; break;
        case 'gate_blocked': gated++; break;
        case 'stopped': stopped++; break;
        default: failed++;
      }
    } catch (err) {
      console.error(`[SequenceRunnerV2] enrollment ${enrollment.id} error:`, err.message);
      failed++;
    }
  }
  if (r.rows.length > 0) {
    console.log(`[SequenceRunnerV2] ${startedAt.toISOString()}: due=${r.rows.length} sent=${sent} gated=${gated} stopped=${stopped} failed=${failed}`);
  }
  return { due: r.rows.length, sent, gated, stopped, failed };
}

async function enrollOne(pool, recipientId) {
  const emailExpr = _coalesceEmailExpr('p');
  const r = await pool.query(
    `SELECT id, ${emailExpr} AS email FROM ${RECIPIENT_TABLE} p WHERE p.id = $1 LIMIT 1`,
    [recipientId]
  );
  if (r.rows.length === 0 || !r.rows[0].email) {
    throw new Error(`recipient ${recipientId} missing or has no email`);
  }
  const recipient = r.rows[0];
  // Deterministic A/B hash: bucket by recipient_id
  const ab = recipientId % 2 === 0 ? 'a' : 'b';
  const ins = await pool.query(
    `INSERT INTO v2_supply_enrollments
       (recipient_id, recipient_email, platform, sequence_name, current_step, next_send_at, ab_cohort)
     VALUES ($1, $2, $3, $4, 0, NOW(), $5)
     ON CONFLICT (recipient_id, platform, sequence_name) DO NOTHING
     RETURNING id`,
    [recipientId, recipient.email, PLATFORM, SEQUENCE_NAME, ab]
  );
  return { enrollment_id: ins.rows[0]?.id, duplicate: ins.rowCount === 0 };
}

async function enrollCohort(pool, recipientIds) {
  let enrolled = 0, duplicates = 0, errored = 0;
  for (const id of recipientIds) {
    try {
      const r = await enrollOne(pool, id);
      if (r.duplicate) duplicates++; else enrolled++;
    } catch (err) {
      console.error(`[SequenceRunnerV2] enroll ${id} failed:`, err.message);
      errored++;
    }
  }
  return { enrolled, duplicates, errored };
}

module.exports = {
  // Exposed for tests only.
  _internals: { _appendCASLFooter, _checkStopConditions, _isSharedInbox, RECIPIENT_EMAIL_COLS, V2_SEQUENCE_NAME, V3_SEQUENCE_NAME },
  PLATFORM,
  SEQUENCE_NAME,
  SEQUENCE_STEPS,
  runOnce,
  processOne,
  renderTouch,
  enrollOne,
  enrollCohort
};
