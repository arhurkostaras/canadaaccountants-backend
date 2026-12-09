// Inbound mail polling cron (Section 4.0 of campaign brief v1.7).
// Polls arthur@negotiateandwin.com (Google Workspace) every 5 minutes via IMAP,
// extracts platform from Delivered-To / X-Forwarded-To / X-Original-To / To headers,
// and dispatches each message to the right backend's /api/inbound endpoint.
//
// All four platforms' inbound replies already aggregate into this one mailbox via
// existing forwarding rules (Cloudflare Email Routing for ACC + CBE; Porkbun for
// LAW + INV). No DNS changes required.
//
// Failure mode: if any step fails, the message stays UNSEEN in the mailbox and the
// next poll cycle retries. consecutive_failures counter tracks streaks; after 3
// consecutive failures, an alert email goes to Arthur.

const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');
const crypto = require('crypto');
const dailyDigest = require('./daily-digest');

// Map original recipient address → platform key + backend URL env var name.
// ACC self-dispatch: prefer ACC_BACKEND_URL if set, else derive from Railway's
// auto-injected RAILWAY_PUBLIC_DOMAIN, else localhost on the server's PORT.
const _selfUrl = process.env.ACC_BACKEND_URL
  || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : null)
  || `http://localhost:${process.env.PORT || 8080}`;

const PLATFORM_ROUTING = {
  'arthur@canadaaccountants.app': { platform: 'acc', backendUrl: _selfUrl },
  'arthur@canadalawyers.app':     { platform: 'law', backendUrl: process.env.LAW_BACKEND_URL },
  'arthur@canadainvesting.app':   { platform: 'inv', backendUrl: process.env.INV_BACKEND_URL },
  'arthur@canadabusinessexits.app': { platform: 'cbe', backendUrl: process.env.CBE_BACKEND_URL }
};

// support@ mail is stored in ACC's own inbound_messages as manual_review (never
// dispatched to a platform classifier, so nobody writing to support@ gets an
// auto-reply) and checked for removal/correction language, which fires the
// immediate [REMOVAL REQUEST] alert. The daily digest lists every support@ row.
for (const [address, platform] of Object.entries(dailyDigest.SUPPORT_ADDRESSES)) {
  PLATFORM_ROUTING[address] = { platform, support: true };
}

// Header preference order for extracting the original recipient before forwarding
const RECIPIENT_HEADER_ORDER = ['delivered-to', 'x-forwarded-to', 'x-original-to', 'to'];

function _normalizeAddress(value) {
  if (!value) return null;
  // Mail-parser returns Address objects with .text (display) or .value (parsed array)
  if (typeof value === 'string') {
    const m = value.match(/<([^>]+)>/);
    return (m ? m[1] : value).toLowerCase().trim();
  }
  if (value.value && Array.isArray(value.value) && value.value.length > 0) {
    return (value.value[0].address || '').toLowerCase().trim();
  }
  if (value.text) {
    return _normalizeAddress(value.text);
  }
  return null;
}

function _resolvePlatform(parsed) {
  // mailparser-normalized headers live on parsed.headers (a Map). Raw headers on
  // parsed.headerLines. Try the preference order, then the To header as last resort.
  for (const headerName of RECIPIENT_HEADER_ORDER) {
    const raw = parsed.headers.get(headerName);
    const normalized = _normalizeAddress(raw);
    if (normalized && PLATFORM_ROUTING[normalized]) {
      return { recipient: normalized, ...PLATFORM_ROUTING[normalized] };
    }
  }
  return null;
}

function _hmacSign(secret, ts, payload) {
  return crypto.createHmac('sha256', secret).update(`${ts}.${payload}`).digest('hex');
}

async function _dispatchToBackend(route, messagePayload) {
  if (!route.backendUrl) {
    throw new Error(`backend URL not configured for platform ${route.platform}`);
  }
  const secret = process.env.INBOUND_WEBHOOK_SECRET;
  if (!secret) {
    throw new Error('INBOUND_WEBHOOK_SECRET not configured');
  }
  const body = JSON.stringify(messagePayload);
  const ts = Math.floor(Date.now() / 1000).toString();
  const sig = _hmacSign(secret, ts, body);
  const url = `${route.backendUrl.replace(/\/$/, '')}/api/inbound`;
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Inbound-Timestamp': ts,
        'X-Inbound-Signature': sig
      },
      body
    });
  } catch (fetchErr) {
    const cause = fetchErr.cause ? ` (cause: ${fetchErr.cause.message || fetchErr.cause})` : '';
    throw new Error(`fetch to ${url} failed: ${fetchErr.message}${cause}`);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`backend ${route.platform} at ${url} returned ${res.status}: ${text.slice(0, 200)}`);
  }
  return res.json().catch(() => ({}));
}

// Custom IMAP keyword the poller uses to track its own processing state,
// independent of \Seen (which Arthur's normal inbox reading also toggles).
// Without this, auto-replies that Arthur reads before the next poll cycle
// (mobile notification, desktop preview) become invisible to the poller
// because \Seen is already true. With this keyword, we track dispatch state
// in a poller-owned namespace.
const POLLER_KEYWORD = 'PlatformInboundDispatched';

// Store a support@ message locally. Returns the new row id, or null when the
// message_id was already stored (idempotent across poll cycles).
async function _storeSupportMessage(pool, route, payload) {
  const r = await pool.query(
    `INSERT INTO inbound_messages
       (platform, from_email, to_email, subject, body_text, body_html, message_id, received_at,
        classification_status, classification_decision, processed_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'manual_review', 'manual', NOW())
     ON CONFLICT (message_id) DO NOTHING
     RETURNING id`,
    [route.platform, payload.from_email, payload.to_email, payload.subject, payload.body_text, payload.body_html, payload.message_id, payload.received_at]
  );
  return r.rowCount > 0 ? r.rows[0].id : null;
}

async function _processMessage(client, uid, parsed, flags, pool) {
  if (flags && flags.has(POLLER_KEYWORD)) {
    // Already dispatched by a prior poll cycle. Skip.
    return { skipped: true, reason: 'already dispatched' };
  }
  const route = _resolvePlatform(parsed);
  if (!route) {
    // Mail not addressed to any of the four platform reply-tos — leave it alone.
    // This is Arthur's personal inbox traffic. We do not mark with our keyword
    // so the cost of re-checking on every poll is a single header parse.
    return { skipped: true, reason: 'not platform mail' };
  }
  const messageId = parsed.messageId || `synthetic-${parsed.from?.value?.[0]?.address || 'unknown'}-${parsed.date?.toISOString() || Date.now()}-${uid}`;
  const payload = {
    from_email: _normalizeAddress(parsed.from) || 'unknown@unknown',
    to_email: route.recipient,
    subject: parsed.subject || null,
    body_text: parsed.text || '',
    body_html: parsed.html || null,
    message_id: messageId,
    received_at: (parsed.date || new Date()).toISOString()
  };
  if (route.support) {
    const storedId = await _storeSupportMessage(pool, route, payload);
    if (storedId && dailyDigest.isRemovalRequest(payload)) {
      // Alert before flagging the IMAP keyword: if the alert throws, the next
      // poll retries and the ON CONFLICT insert keeps it from double-storing.
      await dailyDigest.sendRemovalAlert({ ...payload, platform: route.platform });
    }
    await client.messageFlagsAdd({ uid }, ['\\Seen', POLLER_KEYWORD], { uid: true });
    return { dispatched: true, support: true, platform: route.platform, message_id: messageId, stored: storedId !== null };
  }
  await _dispatchToBackend(route, payload);
  // Mark our custom keyword (and \Seen as a courtesy) only after successful
  // dispatch so failures retry on the next poll. The keyword is what gates
  // duplicate dispatch; \Seen is independent and may already be true if
  // Arthur read the message before this poll cycle ran.
  await client.messageFlagsAdd({ uid }, ['\\Seen', POLLER_KEYWORD], { uid: true });
  return { dispatched: true, platform: route.platform, message_id: messageId };
}

// ImapFlow reports a server NO/BAD reply as the bare message "Command failed";
// the server's own words (e.g. Gmail's bandwidth-limit text) are on separate
// properties. Fold them in so logs and the alert email say what went wrong.
function _imapErrorDetail(err) {
  if (!err) return 'unknown error';
  const parts = [err.message || String(err)];
  if (err.serverResponseCode) parts.push(`[${err.serverResponseCode}]`);
  if (err.responseText && err.responseText !== err.message) parts.push(err.responseText);
  if (err.code && !parts.some(p => p.includes(err.code))) parts.push(`(${err.code})`);
  return parts.join(' ');
}

// Phase 1 of a poll: one FETCH of flags plus the routing headers for every
// message in the window. A few hundred bytes per message, where downloading
// every full message (attachments included) every 5 minutes ran into Gmail's
// IMAP bandwidth limit and failed the poll with "Command failed".
async function _listCandidates(client, uids) {
  const candidates = [];
  let skipped = 0;
  if (uids.length === 0) return { candidates, skipped };
  for await (const msg of client.fetch(uids, { uid: true, flags: true, headers: RECIPIENT_HEADER_ORDER }, { uid: true })) {
    if (msg.flags && msg.flags.has(POLLER_KEYWORD)) { skipped++; continue; }
    const headerOnly = msg.headers ? await simpleParser(msg.headers) : null;
    if (!headerOnly || !_resolvePlatform(headerOnly)) { skipped++; continue; }
    candidates.push(msg.uid);
  }
  return { candidates, skipped };
}

// The cron fires every 5 minutes whether or not the last poll finished; two
// overlapping IMAP sessions double the load and can trip Gmail's limits.
let _pollInFlight = false;

async function pollOnce(pool) {
  if (_pollInFlight) {
    console.warn('[InboundPoller] previous poll still running; skipping this cycle');
    return { ok: true, skipped_cycle: true };
  }
  _pollInFlight = true;
  try {
    return await _pollOnceInner(pool);
  } finally {
    _pollInFlight = false;
  }
}

async function _pollOnceInner(pool) {
  const startedAt = new Date();
  const appPassword = process.env.GMAIL_IMAP_APP_PASSWORD;
  // No default mailbox: an unset user must never fall back to a personal inbox.
  const mailboxUser = (process.env.GMAIL_IMAP_USER || '').trim();
  if (!mailboxUser) {
    const err = new Error('GMAIL_IMAP_USER not configured');
    await _writeStatus(pool, { status: 'failed', error: err.message, count: 0, increment_failures: true });
    console.error('[InboundPoller] aborting:', err.message);
    return { ok: false, error: err.message };
  }
  if (!appPassword) {
    const err = new Error('GMAIL_IMAP_APP_PASSWORD not configured');
    await _writeStatus(pool, { status: 'failed', error: err.message, count: 0, increment_failures: true });
    console.error('[InboundPoller] aborting:', err.message);
    return { ok: false, error: err.message };
  }
  const client = new ImapFlow({
    host: 'imap.gmail.com',
    port: 993,
    secure: true,
    auth: { user: mailboxUser, pass: appPassword },
    logger: false
  });
  let dispatched = 0;
  let skipped = 0;
  let errored = 0;
  try {
    await client.connect();
    const lock = await client.getMailboxLock('INBOX');
    try {
      // Search by date only, no unseen filter. Arthur's read state on his
      // own inbox is orthogonal to whether our poller has dispatched the
      // message. The POLLER_KEYWORD on each message is what gates duplicate
      // dispatch — see _processMessage.
      const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000); // last 7d window
      const uids = await client.search({ since }, { uid: true });
      const listed = await _listCandidates(client, uids);
      skipped += listed.skipped;
      for (const uid of listed.candidates) {
        if (!client.usable) {
          // The connection dropped mid-poll. Every further command would fail
          // with "Connection not available"; stop and let the next cycle retry.
          throw new Error('IMAP connection lost mid-poll');
        }
        try {
          const downloaded = await client.fetchOne(uid, { source: true, flags: true }, { uid: true });
          if (!downloaded?.source) {
            errored++;
            console.error(`[InboundPoller] uid ${uid}: no source`);
            continue;
          }
          const parsed = await simpleParser(downloaded.source);
          const result = await _processMessage(client, uid, parsed, downloaded.flags, pool);
          if (result.skipped) skipped++;
          else if (result.dispatched) dispatched++;
        } catch (perMsgErr) {
          errored++;
          console.error(`[InboundPoller] uid ${uid} processing error:`, _imapErrorDetail(perMsgErr));
          // Leave UNSEEN; next poll retries.
        }
      }
    } finally {
      lock.release();
    }
    await client.logout();
    const ok = errored === 0;
    await _writeStatus(pool, {
      status: ok ? 'ok' : 'partial',
      error: ok ? null : `${errored} message(s) errored this poll`,
      count: dispatched,
      increment_failures: !ok && dispatched === 0
    });
    console.log(`[InboundPoller] ${startedAt.toISOString()}: dispatched=${dispatched} skipped=${skipped} errored=${errored}`);
    return { ok, dispatched, skipped, errored };
  } catch (connErr) {
    const detail = _imapErrorDetail(connErr);
    console.error('[InboundPoller] connection or fetch error:', detail);
    try { await client.logout(); } catch (_) { /* socket already dead */ }
    await _writeStatus(pool, { status: 'failed', error: detail, count: dispatched, increment_failures: dispatched === 0 });
    await _maybeAlert(pool, detail);
    return { ok: false, error: detail, dispatched };
  }
}

async function _writeStatus(pool, { status, error, count, increment_failures }) {
  try {
    if (increment_failures) {
      await pool.query(
        `UPDATE inbound_poll_status
         SET last_poll_at = NOW(), last_poll_status = $1, last_poll_message_count = $2,
             last_poll_error = $3, consecutive_failures = consecutive_failures + 1, updated_at = NOW()
         WHERE id = 1`,
        [status, count, error]
      );
    } else {
      await pool.query(
        `UPDATE inbound_poll_status
         SET last_poll_at = NOW(), last_poll_status = $1, last_poll_message_count = $2,
             last_poll_error = $3, consecutive_failures = 0, updated_at = NOW()
         WHERE id = 1`,
        [status, count, error]
      );
    }
  } catch (dbErr) {
    console.error('[InboundPoller] status write failed:', dbErr.message);
  }
}

async function _maybeAlert(pool, errorMessage) {
  try {
    const r = await pool.query(`SELECT consecutive_failures FROM inbound_poll_status WHERE id = 1`);
    const failures = r.rows[0]?.consecutive_failures || 0;
    if (failures !== 3) return; // alert exactly once on the 3rd failure; not on 4+
    const { Resend } = require('resend');
    const resend = new Resend(process.env.RESEND_API_KEY);
    await resend.emails.send({
      from: process.env.FROM_EMAIL || 'noreply@canadaaccountants.app',
      to: process.env.ADMIN_EMAIL || 'arthur@negotiateandwin.com',
      subject: '[INBOUND-POLLER] 3 consecutive failures',
      text: `The inbound mail polling cron has failed 3 times in a row.\n\nLatest error: ${errorMessage}\n\nCheck /api/admin/inbound-health for current state. Polling will keep retrying every 5 minutes; alerts will not repeat until consecutive_failures resets to 0.`
    });
  } catch (alertErr) {
    console.error('[InboundPoller] alert send failed:', alertErr.message);
  }
}

module.exports = { pollOnce, _processMessage, _resolvePlatform, _listCandidates, _imapErrorDetail, PLATFORM_ROUTING, POLLER_KEYWORD };
