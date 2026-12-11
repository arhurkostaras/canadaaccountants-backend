const Sentry = require('@sentry/node');
// Initialize Sentry before anything else (BP-002: before the express import, so
// errors thrown while Express is setting up are captured). process.env is
// runtime-injected (no dotenv in this file), so SENTRY_DSN resolves here.
if (process.env.SENTRY_DSN) {
  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    environment: process.env.NODE_ENV || 'production',
    tracesSampleRate: 0.2,
  });
}
const express = require('express');
const { wrapPoolQuery } = require('./utils/db-error-reporter');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');
const rateLimit = require('express-rate-limit');
const { sendEmail, sendFrictionMatchNotification, sendCPAOnboardingEmail, sendCPARegistrationConfirmation, sendContactFormEmail, sendCPAVerificationEmail, sendPasswordResetEmail, sendReferralEmail } = require('./services/email');
const dailyDigest = require('./services/daily-digest');
const { cpaEligibility } = require('./services/cpa-match-eligibility');
const { OutreachEngine, CPA_ACQUISITION_TEMPLATE, SME_ACQUISITION_TEMPLATE } = require('./services/outreach');
const { CRMService, SequenceEngine, CRMIntelligence } = require('./services/crm');
const { generateBio, calculateSEOScore, generateOutreachTemplate } = require('./services/ai');
const profileDisputes = require('./services/profile-disputes');
const { createProfileDisputeRoutes } = require('./routes/profile-disputes');
const crypto = require('crypto');
const cron = require('node-cron');
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY || '');

const FRONTEND_URL = process.env.FRONTEND_URL || 'https://canadaaccountants.app';
const BACKEND_URL = process.env.BACKEND_URL || 'https://canadaaccountants-backend-production-1d8f.up.railway.app';
// Canonical claim URL helper — every email CTA must route through this so the
// redirect endpoint can resolve recipient_id → unsubscribe_token → /claim-profile?ref=...
const claimRedirectUrl = (recipientId) => `${BACKEND_URL}/api/c/${recipientId}`;
const STRIPE_PRICES = {
  associate: process.env.STRIPE_PRICE_ASSOCIATE || '',
  professional: process.env.STRIPE_PRICE_PROFESSIONAL || '',
  enterprise: process.env.STRIPE_PRICE_ENTERPRISE || '',
  associate_monthly: process.env.STRIPE_PRICE_ASSOCIATE || '',
  professional_monthly: process.env.STRIPE_PRICE_PROFESSIONAL || '',
  enterprise_monthly: process.env.STRIPE_PRICE_ENTERPRISE || '',
  associate_yearly: process.env.STRIPE_PRICE_ASSOCIATE_YEARLY || '',
  professional_yearly: process.env.STRIPE_PRICE_PROFESSIONAL_YEARLY || '',
  enterprise_yearly: process.env.STRIPE_PRICE_ENTERPRISE_YEARLY || '',
};

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  console.error('[FATAL] JWT_SECRET environment variable is not set; refusing to start');
  process.exit(1);
}

const app = express();
const PORT = process.env.PORT || 3000;

// Sentry request handler (must be first middleware)
if (process.env.SENTRY_DSN && Sentry.Handlers) {
  app.use(Sentry.Handlers.requestHandler());
} else if (process.env.SENTRY_DSN && Sentry.setupExpressErrorHandler) {
  // Sentry SDK v8+ — setupExpressErrorHandler is called after routes
}

// CORS Configuration
app.use(cors({
  origin: '*',
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));

// Stripe webhook — must be before JSON parser (needs raw body)
// Paid onboarding credential issuance (UX audit 2026-07-02): every activation
// path used to create users with bcrypt(randomBytes) placeholders and no way
// to ever log in, while the welcome CTA pointed at /dashboard (a 404). This
// mints a password-setup token (same mechanics as forgot-password; 72h window
// for onboarding vs 1h for resets) and returns the setup URL for welcome CTAs.
async function issuePasswordSetupUrl(userId) {
  const setupToken = require('crypto').randomBytes(32).toString('hex');
  const setupTokenHash = require('crypto').createHash('sha256').update(setupToken).digest('hex');
  const expires = new Date(Date.now() + 72 * 60 * 60 * 1000);
  await pool.query(
    'UPDATE users SET reset_token_hash = $1, reset_token_expires = $2 WHERE id = $3',
    [setupTokenHash, expires, userId]
  );
  return `${FRONTEND_URL}/reset-password?token=${setupToken}&welcome=1`;
}

// ── Payment-to-perk helpers (hotfix 2026-10-05) ──────────────────────────
// Paid tiers are stored without the interval suffix so MRR queries count them
// ("professional_yearly" used to fall through to $0).
const baseTier = (t) => String(t || 'professional').replace(/_(monthly|yearly)$/, '');

// The emailed checkout button (/api/checkout/:tier) carried no profile or user
// id, so a payer matched none of the webhook's write branches and got nothing.
// Resolve them by the email they paid with.
async function resolvePayerByEmail(email) {
  const out = { userId: null, cpaProfileId: null };
  if (!email) return out;
  const u = await pool.query('SELECT id FROM users WHERE LOWER(email) = LOWER($1) ORDER BY id DESC LIMIT 1', [email]);
  if (u.rows.length) out.userId = String(u.rows[0].id);
  const cp = await pool.query(
    'SELECT id FROM cpa_profiles WHERE LOWER(email) = LOWER($1) OR ($2::int IS NOT NULL AND user_id = $2::int) ORDER BY id DESC LIMIT 1',
    [email, out.userId]
  );
  if (cp.rows.length) out.cpaProfileId = String(cp.rows[0].id);
  return out;
}

async function upsertCpaSubscription(cpaProfileId, session, tier) {
  // The upsert below needs this unique index; production did not have it
  // (pg_indexes, 2026-09-07). If this CREATE fails the ON CONFLICT raises
  // "no unique or exclusion constraint" and the subscription row is never written.
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_cpa_subs_profile_id ON cpa_subscriptions (cpa_profile_id)`).catch(err => {
    console.error('[Stripe Webhook] cpa_subscriptions unique index create failed (upsert will fail):', err.message);
  });
  // Production columns (information_schema, 2026-09-07): the plan column is
  // `tier`, not `plan_type`, and `email` is NOT NULL with no default.
  await pool.query(
    `INSERT INTO cpa_subscriptions (cpa_profile_id, tier, status, stripe_subscription_id, stripe_customer_id, email, current_period_start)
     VALUES ($3, $4, 'active', $1, $2, $5, NOW())
     ON CONFLICT (cpa_profile_id) DO UPDATE SET stripe_subscription_id = $1, stripe_customer_id = $2, status = 'active', tier = $4, current_period_start = NOW(), updated_at = NOW()`,
    [session.subscription, session.customer, cpaProfileId, baseTier(tier), session.customer_email || session.customer_details?.email || '']
  );
  await pool.query(
    `UPDATE cpa_profiles SET subscription_tier = $1, subscription_status = 'active' WHERE id::text = $2::text`,
    [baseTier(tier), String(cpaProfileId)]
  );
}

// Mirror a subscription's end (or return) onto every table a perk gate reads:
// cpa_subscriptions, cpa_profiles and users. Before this, a canceled member
// kept the paid flags on users and cpa_profiles (BP-008 class).
async function syncPerksForSubscription(stripeSubscriptionId, stripeCustomerId, active) {
  const status = active ? 'active' : 'canceled';
  const subRows = await pool.query(
    `SELECT cpa_profile_id FROM cpa_subscriptions WHERE stripe_subscription_id = $1`, [stripeSubscriptionId]
  );
  for (const row of subRows.rows) {
    await pool.query(`UPDATE cpa_profiles SET subscription_status = $1 WHERE id::text = $2::text`, [status, String(row.cpa_profile_id)]);
  }
  if (stripeCustomerId) {
    await pool.query(`UPDATE users SET subscription_status = $1 WHERE stripe_customer_id = $2`, [status, stripeCustomerId]);
  }
}

app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  const sig = req.headers['stripe-signature'];
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

  if (!webhookSecret || !sig) {
    return res.status(400).json({ error: 'Missing webhook secret or signature' });
  }

  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, sig, webhookSecret);
  } catch (err) {
    console.error('Stripe webhook signature verification failed:', err.message);
    return res.status(400).json({ error: 'Webhook signature verification failed' });
  }

  try {
    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object;
        let cpaProfileId = session.metadata?.cpa_profile_id || null;
        const planType = session.metadata?.plan_type;
        let userId = session.metadata?.userId || null;
        const tier = session.metadata?.tier || planType;
        const applicationId = session.metadata?.application_id;
        const payerEmail = (session.customer_details?.email || session.customer_email || '').trim();
        // Email-checkout payers arrive with no ids in metadata: resolve them by email.
        if (session.subscription && payerEmail && (!cpaProfileId || !userId)) {
          const resolved = await resolvePayerByEmail(payerEmail);
          cpaProfileId = cpaProfileId || resolved.cpaProfileId;
          userId = userId || resolved.userId;
        }
        if (cpaProfileId && session.subscription) {
          await upsertCpaSubscription(cpaProfileId, session, tier);
        }
        // Update users table with subscription info for upgrade gate
        if (userId) {
          await pool.query(
            `UPDATE users SET subscription_tier = $1, subscription_status = 'active', stripe_customer_id = $2 WHERE id = $3`,
            [baseTier(tier), session.customer, userId]
          );
          console.log(`[Stripe] User ${userId} subscribed to ${baseTier(tier)}`);
        }
        // A payment nobody can be matched to must never disappear silently.
        if (session.subscription && !cpaProfileId && !userId && !applicationId) {
          console.error(`[Stripe] UNMATCHED PAYMENT: session ${session.id}, email ${payerEmail || '(none)'}, tier ${tier}`);
          sendEmail({
            to: process.env.ADMIN_EMAIL || 'arthur@negotiateandwin.com',
            subject: `UNMATCHED PAYMENT: ${payerEmail || 'no email'} paid for ${baseTier(tier)}; perks not granted`,
            html: `<p>A Stripe checkout completed but no CanadaAccountants user, profile or application matches the payer.</p>
                   <p>Email: <strong>${payerEmail || '(none)'}</strong><br>Tier: ${baseTier(tier)}<br>Session: <code>${session.id}</code><br>Customer: <code>${session.customer}</code><br>Subscription: <code>${session.subscription}</code></p>
                   <p>Grant access by hand and reply to the member.</p>`,
          }).catch(err => console.error('[Stripe] unmatched-payment alert failed:', err.message));
        }

        // Handle application payment (auto-approved, email checkout, or manually approved)
        if (applicationId && (session.metadata?.source === 'auto_approved_application' || session.metadata?.source === 'email_checkout')) {
          const appTier = session.metadata?.tier || 'professional';
          await pool.query(
            `UPDATE cpa_applications SET status = 'paid', reviewed_at = COALESCE(reviewed_at, NOW()), notes = COALESCE(notes || ' | ', '') || $1 WHERE id = $2`,
            [`Paid: ${appTier} tier, Stripe session ${session.id}`, applicationId]
          );

          // Look up applicant details for confirmation email
          const appRow = await pool.query(`SELECT full_name, email, firm_name FROM cpa_applications WHERE id = $1`, [applicationId]);
          if (appRow.rows.length > 0) {
            const applicant = appRow.rows[0];
            const appFirstName = applicant.full_name.split(' ')[0] || 'there';

            // Notify admin of payment
            const adminEmail = process.env.ADMIN_EMAIL || 'arthur@negotiateandwin.com';
            sendEmail({
              to: adminEmail,
              subject: `PAYMENT RECEIVED: CPA Application #${applicationId} -- ${applicant.full_name} (${appTier})`,
              html: `
                <h2 style="color:#059669;">Application Payment Received</h2>
                <p><strong>${applicant.full_name}</strong> (${applicant.email}) paid for the <strong>${appTier}</strong> tier.</p>
                <p>Firm: ${applicant.firm_name}</p>
                <p>Stripe Session: <code>${session.id}</code></p>
                <p>Application ID: #${applicationId}</p>
              `,
            }).catch(err => console.error('Admin payment notification error (non-fatal):', err.message));

            console.log(`[Stripe] Application #${applicationId} paid: ${appTier} tier by ${applicant.full_name}`);

            // Create cpa_profile so this CPA is visible to matching
            try {
              const existingProfile = await pool.query('SELECT id FROM cpa_profiles WHERE email = $1', [applicant.email]);
              let profileId;
              const nameParts = (applicant.full_name || '').split(' ');
              const firstName = nameParts[0] || '';
              const lastName = nameParts.slice(1).join(' ') || '';

              if (existingProfile.rows.length > 0) {
                profileId = existingProfile.rows[0].id;
                await pool.query(
                  `UPDATE cpa_profiles SET subscription_tier = $1, subscription_status = 'active',
                   profile_status = 'active', verification_status = CASE WHEN cpa_profiles.verification_status = 'verified' THEN 'verified' ELSE 'registry_checked' END, is_active = true, updated_date = NOW()
                   WHERE id = $2`,
                  [appTier || 'professional', profileId]
                );
              } else {
                const passwordHash = await bcrypt.hash(require('crypto').randomBytes(32).toString('hex'), 10);
                // Select-then-insert: production users has no UNIQUE(email), so any
                // ON CONFLICT (email) form fails outright ("no unique or exclusion
                // constraint matching the ON CONFLICT specification", found live 2026-07-02).
                const existingUser = await pool.query('SELECT id FROM users WHERE email = $1', [applicant.email]);
                const memberUserId = existingUser.rows.length
                  ? existingUser.rows[0].id
                  : (await pool.query(
                      `INSERT INTO users (email, password_hash, user_type) VALUES ($1, $2, 'CPA') RETURNING id`,
                      [applicant.email, passwordHash]
                    )).rows[0].id;

                const appFull = await pool.query('SELECT * FROM cpa_applications WHERE id = $1', [applicationId]);
                const appData = appFull.rows[0] || {};

                const newProfile = await pool.query(
                  `INSERT INTO cpa_profiles (cpa_id, user_id, first_name, last_name, email, firm_name, province,
                    specializations, subscription_tier, subscription_status, profile_status, is_active, verification_status)
                   VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'active', 'active', true, 'registry_checked')
                   RETURNING id`,
                  [`app_${applicationId}_${Date.now()}`, memberUserId, firstName, lastName, applicant.email, applicant.firm_name || '',
                   appData.province || '',
                   JSON.stringify(appData.specializations || []),
                   appTier || 'professional']
                );
                profileId = newProfile.rows[0].id;
              }
              console.log(`[Stripe] Created/updated cpa_profile #${profileId} for ${applicant.email}`);
              // Paying applicants also need the rows the member perk gates read.
              if (session.subscription) await upsertCpaSubscription(profileId, session, appTier);
              await pool.query(
                `UPDATE users SET subscription_tier = $1, subscription_status = 'active', stripe_customer_id = $2 WHERE LOWER(email) = LOWER($3)`,
                [baseTier(appTier), session.customer, applicant.email]
              );
            } catch (profileErr) {
              console.error('[Stripe] Profile creation error (non-fatal):', profileErr.message);
            }

            // Activation email LAST, so it can carry the password-setup link for
            // the user row created above. Members had no way to log in: users
            // were created with unusable random hashes and the CTA 404'd.
            try {
              const memberUser = await pool.query('SELECT id FROM users WHERE email = $1', [applicant.email]);
              const setupUrl = memberUser.rows.length
                ? await issuePasswordSetupUrl(memberUser.rows[0].id)
                : `${FRONTEND_URL}/cpa-login`;
              const ctaLabel = memberUser.rows.length ? 'Set Your Password & Open Your Dashboard' : 'Log In to Your Dashboard';
              await sendEmail({
                to: applicant.email,
                subject: 'Welcome to CanadaAccountants.app -- Your Profile is Active!',
                html: `
                  <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:0;">
                    <div style="background:linear-gradient(135deg,#059669,#047857);padding:32px 24px;text-align:center;border-radius:8px 8px 0 0;">
                      <h1 style="color:#ffffff;margin:0;font-size:24px;">You're All Set!</h1>
                      <p style="color:#d1fae5;margin:8px 0 0;font-size:14px;">Your CanadaAccountants profile is now active</p>
                    </div>
                    <div style="padding:32px 24px;background:#ffffff;">
                      <p style="color:#1a1a1a;font-size:16px;">Hi ${appFirstName},</p>
                      <p style="color:#333;font-size:15px;">Your <strong>${appTier.charAt(0).toUpperCase() + appTier.slice(1)}</strong> membership is confirmed. Your CPA profile, cross-checked against provincial CPA registry records, is now live on CanadaAccountants.app and you'll start receiving client referrals.</p>
                      <p style="color:#333;font-size:15px;">One step left: set your password so you can access your member dashboard any time.</p>
                      <div style="text-align:center;margin:24px 0;">
                        <a href="${setupUrl}" style="display:inline-block;padding:12px 32px;background:linear-gradient(135deg,#2563eb,#1e3a8a);color:#ffffff;text-decoration:none;border-radius:6px;font-size:16px;font-weight:600;">${ctaLabel}</a>
                      </div>
                      <p style="color:#666;font-size:13px;">The link is valid for 72 hours. After that, use "Forgot Password" on the <a href="${FRONTEND_URL}/cpa-login" style="color:#2563eb;">login page</a> with this email address.</p>
                      <p style="color:#666;font-size:13px;">Questions? Contact <a href="mailto:support@canadaaccountants.app" style="color:#2563eb;">support@canadaaccountants.app</a></p>
                    </div>
                    <div style="padding:16px 24px;background:#f8fafc;border-radius:0 0 8px 8px;text-align:center;">
                      <p style="color:#999;font-size:11px;margin:0;">Application ID: #${applicationId}</p>
                    </div>
                  </div>
                `,
              });
              console.log(`[Stripe] Activation email with password setup sent to ${applicant.email}`);
            } catch (welcomeErr) {
              console.error('[Stripe] Activation/setup email error:', welcomeErr.message);
            }
          }
        }

        console.log(`Checkout completed for CPA ${cpaProfileId}, plan: ${planType}`);
        break;
      }
      case 'customer.subscription.updated': {
        const sub = event.data.object;
        await pool.query(
          `UPDATE cpa_subscriptions SET status = $1, current_period_start = $2, current_period_end = $3, updated_at = NOW() WHERE stripe_subscription_id = $4`,
          [sub.status === 'active' ? 'active' : sub.status, new Date(sub.current_period_start * 1000), new Date(sub.current_period_end * 1000), sub.id]
        );
        // past_due keeps perks during Stripe's retry window; terminal states end them.
        if (['canceled', 'unpaid', 'incomplete_expired'].includes(sub.status)) {
          await syncPerksForSubscription(sub.id, sub.customer, false);
        } else if (sub.status === 'active') {
          await syncPerksForSubscription(sub.id, sub.customer, true);
        }
        break;
      }
      case 'customer.subscription.deleted': {
        const sub = event.data.object;
        await pool.query(
          `UPDATE cpa_subscriptions SET status = 'canceled', updated_at = NOW() WHERE stripe_subscription_id = $1`,
          [sub.id]
        );
        await syncPerksForSubscription(sub.id, sub.customer, false);
        break;
      }
      case 'invoice.payment_failed': {
        const invoice = event.data.object;
        if (invoice.subscription) {
          await pool.query(
            `UPDATE cpa_subscriptions SET status = 'past_due', updated_at = NOW() WHERE stripe_subscription_id = $1`,
            [invoice.subscription]
          );
        }
        break;
      }
    }
    res.json({ received: true });
  } catch (error) {
    console.error('Stripe webhook processing error:', error);
    res.status(500).json({ error: 'Webhook processing failed' });
  }
});

// Trust Railway proxy
app.set('trust proxy', 1);

// JSON parsing middleware
app.use(express.json());

// Rate limiting
const globalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, please try again later' }
});
app.use(globalLimiter);

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: { error: 'Too many authentication attempts' }
});
app.use('/api/auth', authLimiter);

const contactLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  message: { error: 'Too many submissions, please try again later' }
});
app.use('/api/contact', contactLimiter);

const resetLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 3,
  message: { error: 'Too many password reset attempts' }
});
app.use('/api/auth/forgot-password', resetLimiter);
app.use('/api/auth/reset-password', resetLimiter);

// JWT Authentication Middleware
const authenticateToken = (req, res, next) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({ error: 'Access token required' });
  }

  jwt.verify(token, JWT_SECRET, (err, user) => {
    if (err) {
      return res.status(403).json({ error: 'Invalid or expired token' });
    }
    req.user = user;
    next();
  });
};

// Admin authorization middleware
const requireAdmin = (req, res, next) => {
  if (req.user.userType !== 'admin') {
    return res.status(403).json({ error: 'Admin access required' });
  }
  next();
};

// CPA authorization middleware
const requireCPA = (req, res, next) => {
  if (req.user.userType !== 'CPA') {
    return res.status(403).json({ error: 'CPA access required' });
  }
  next();
};

// Founder-outreach batch send (Monday Cowork hand-off). Registered ABOVE the
// /api/admin umbrella because it authenticates with a static X-Admin-Token
// (FOUNDER_OUTREACH_TOKEN) instead of the admin JWT; the handler is the auth
// gate. Replaces the old single-recipient /founder-outreach/send route.
const { createFounderOutreachSendHandler } = require('./routes/founder-outreach-send');
app.post('/api/admin/founder-outreach/send', createFounderOutreachSendHandler({
  getPool: () => pool,
  sendEmail,
  getOutreachEngine: () => outreachEngine,
}));

// Admin namespace umbrella — applies authenticateToken + requireAdmin to ALL /api/admin/* routes.
// Defense-in-depth against the "developer forgot to add middleware on new admin route" failure mode.
// Per-route middleware on individual admin routes is still load-bearing; the umbrella backstops it.
app.use('/api/admin', authenticateToken, requireAdmin);

// Profile disputes: public GET/POST /api/profiles/:id/dispute and the admin
// list/resolve routes. Mounted below the umbrella and given the admin
// middlewares explicitly, so its /api/admin/disputes* routes are guarded twice.
app.use(createProfileDisputeRoutes({
  getPool: () => pool,
  sendEmail,
  adminAuth: [authenticateToken, requireAdmin],
}));

// Login endpoint
app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body;

    const userQuery = `
  SELECT u.*, cp.id as cpa_profile_id, cp.first_name, cp.last_name, cp.firm_name
  FROM users u
  LEFT JOIN cpa_profiles cp ON u.id = cp.user_id
  WHERE u.email = $1 AND u.user_type IN ('CPA', 'admin') AND u.is_active = true;
`;
    
    const result = await pool.query(userQuery, [email]);
    
    if (result.rows.length === 0) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }
    
    const user = result.rows[0];
    
    // For now, we'll create a simple password check
    const isValidPassword = await bcrypt.compare(password, user.password_hash);
    
    if (!isValidPassword) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }
    
    // Generate JWT token
    const token = jwt.sign(
      { 
        userId: user.id,
        cpaProfileId: user.cpa_profile_id,
        email: user.email,
        userType: user.user_type 
      },
      JWT_SECRET,
      { expiresIn: '7d' }
    );
    
    // Update last login
    await pool.query(
      'UPDATE users SET last_login = NOW() WHERE id = $1',
      [user.id]
    );
    
    res.json({
      success: true,
      token: token,
      user: {
        id: user.id,
        email: user.email,
        userType: user.user_type,
        firstName: user.first_name,
        lastName: user.last_name,
        firmName: user.firm_name,
      }
    });

  } catch (error) {
    console.error('Login error:', error);
    res.status(500).json({ 
      error: 'Login failed',
      details: error.message 
    });
  }
});

// Token verification endpoint
app.get('/api/auth/verify', authenticateToken, async (req, res) => {
  try {
    // Get fresh user data
    const userQuery = `
      SELECT u.*, cp.first_name, cp.last_name, cp.firm_name 
      FROM users u
      LEFT JOIN cpa_profiles cp ON u.id = cp.user_id
      WHERE u.id = $1;
    `;
    
    const result = await pool.query(userQuery, [req.user.userId]);
    
    if (result.rows.length === 0) {
      return res.status(401).json({ error: 'User not found' });
    }
    
    const user = result.rows[0];
    
    res.json({
      success: true,
      user: {
        id: user.id,
        email: user.email,
        userType: user.user_type,
        firstName: user.first_name,
        lastName: user.last_name,
        firmName: user.firm_name,
      }
    });

  } catch (error) {
    console.error('Token verification error:', error);
    res.status(500).json({ 
      error: 'Token verification failed',
      details: error.message 
    });
  }
});

// Forgot password endpoint
app.post('/api/auth/forgot-password', async (req, res) => {
  try {
    const { email } = req.body;

    if (!email) {
      return res.status(400).json({ error: 'Email is required' });
    }

    // Always return success to avoid revealing whether email exists
    const successResponse = {
      success: true,
      message: 'If an account with that email exists, a password reset link has been sent.'
    };

    // Look up user
    const userResult = await pool.query(
      'SELECT id, email, user_type FROM users WHERE email = $1 AND is_active = true',
      [email]
    );

    if (userResult.rows.length === 0) {
      return res.json(successResponse);
    }

    const user = userResult.rows[0];

    // Generate reset token
    const resetToken = crypto.randomBytes(32).toString('hex');
    const resetTokenHash = crypto.createHash('sha256').update(resetToken).digest('hex');
    const expires = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

    // Store hashed token in DB
    await pool.query(
      'UPDATE users SET reset_token_hash = $1, reset_token_expires = $2 WHERE id = $3',
      [resetTokenHash, expires, user.id]
    );

    // Get first name for email
    const profileResult = await pool.query(
      'SELECT first_name FROM cpa_profiles WHERE user_id = $1 LIMIT 1',
      [user.id]
    );
    const firstName = profileResult.rows.length > 0 ? profileResult.rows[0].first_name : null;

    // Send reset email
    const frontendUrl = FRONTEND_URL;
    const resetUrl = `${frontendUrl}/reset-password?token=${resetToken}`;

    sendPasswordResetEmail({ email: user.email, resetUrl, firstName }).catch(err => {
      console.error('Password reset email error (non-fatal):', err.message);
    });

    res.json(successResponse);
  } catch (error) {
    console.error('Forgot password error:', error);
    res.status(500).json({ error: 'Failed to process password reset request' });
  }
});

// Reset password endpoint
app.post('/api/auth/reset-password', async (req, res) => {
  try {
    const { token, newPassword } = req.body;

    if (!token || !newPassword) {
      return res.status(400).json({ error: 'Token and new password are required' });
    }

    if (newPassword.length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters' });
    }

    // Hash the token to compare with stored hash
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');

    // Find user with matching token that hasn't expired
    const userResult = await pool.query(
      'SELECT id, email FROM users WHERE reset_token_hash = $1 AND reset_token_expires > NOW()',
      [tokenHash]
    );

    if (userResult.rows.length === 0) {
      return res.status(400).json({ error: 'Invalid or expired reset token' });
    }

    const user = userResult.rows[0];

    // Hash new password
    const passwordHash = await bcrypt.hash(newPassword, 10);

    // Update password and clear reset token
    await pool.query(
      'UPDATE users SET password_hash = $1, reset_token_hash = NULL, reset_token_expires = NULL WHERE id = $2',
      [passwordHash, user.id]
    );

    res.json({ success: true, message: 'Password has been reset successfully. You can now log in.' });
  } catch (error) {
    console.error('Reset password error:', error);
    res.status(500).json({ error: 'Failed to reset password' });
  }
});

// Health check endpoint for Railway
app.get('/health', async (req, res) => {
  const start = Date.now();
  let dbStatus = 'disconnected';
  try {
    await pool.query('SELECT 1');
    dbStatus = 'connected';
  } catch (e) {
    dbStatus = 'error: ' + e.message;
  }
  const ok = dbStatus === 'connected';
  res.status(ok ? 200 : 503).json({
    status: ok ? 'OK' : 'DEGRADED',
    message: 'CanadaAccountants Backend',
    timestamp: new Date().toISOString(),
    uptime_seconds: Math.floor(process.uptime()),
    response_ms: Date.now() - start,
    services: { database: dbStatus }
  });
});

// Simple test endpoint
app.get('/api/test', (req, res) => {
  res.json({ 
    message: 'Test endpoint working!', 
    timestamp: new Date().toISOString() 
  });
});

// Root endpoint - fixes "Cannot GET /" error
app.get('/', (req, res) => {
  res.json({
    message: 'CanadaAccountants API is running',
    version: '1.0.0',
    endpoints: {
      health: '/health',
      cpaRegistration: '/api/cpa-registration',
      performanceScore: '/api/performance/score',
      matchCpas: '/api/match-cpas',
      frictionElimination: '/api/friction/*'
    },
    timestamp: new Date().toISOString()
  });
});

// CPA Registration endpoint for your pricing page form
app.post('/api/cpa-registration', async (req, res) => {
  try {
    const registrationData = req.body;
    
    console.log('🎉 Processing CPA registration:', registrationData);

    // Generate unique registration ID
    const registrationId = `reg_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    
    // Store CPA registration in database
    const insertQuery = `
      INSERT INTO cpa_profiles (
    cpa_id, first_name, last_name, email, phone, firm_name,
    province, years_experience, firm_size, designation, industries_served,
    hourly_rate_min, profile_status, verification_status, created_date
) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, NOW())
ON CONFLICT (email) 
DO UPDATE SET 
    first_name = EXCLUDED.first_name,
    last_name = EXCLUDED.last_name,
    phone = EXCLUDED.phone,
    firm_name = EXCLUDED.firm_name,
    province = EXCLUDED.province,
    years_experience = EXCLUDED.years_experience,
    firm_size = EXCLUDED.firm_size,
    specializations = EXCLUDED.specializations,
    industries_served = EXCLUDED.industries_served,
    hourly_rate_min = EXCLUDED.hourly_rate_min,
    profile_status = EXCLUDED.profile_status,
    verification_status = CASE WHEN cpa_profiles.verification_status = 'verified' THEN 'verified' ELSE EXCLUDED.verification_status END,
    updated_date = NOW()
RETURNING *;
    `;

    const result = await pool.query(insertQuery, [
      registrationId,                                    // $1 - cpa_id
      registrationData.firstName || '',                  // $2 - first_name
      registrationData.lastName || '',                   // $3 - last_name
      registrationData.email || '',                      // $4 - email
      registrationData.phone || '',                      // $5 - phone
      registrationData.firmName || '',                   // $6 - firm_name
      registrationData.province || '',                   // $7 - province
      parseInt(registrationData.experience) || 0,
      registrationData.firmSize || '',                   // $9 - firm_size
      JSON.stringify(registrationData.services || []),   // $10 - services
      JSON.stringify(registrationData.industries || []), // $11 - industries_served
      parseFloat(registrationData.hourlyRate) || 0,     // $12 - hourly_rate_min
      'pending',                                         // $13 - profile_status
      'unverified'                                       // $14 - verification_status
    ]);
  

    res.json({
      success: true,
      registrationId: registrationId,
      message: 'CPA registration successful',
      data: result.rows[0],
      timestamp: new Date().toISOString()
    });

    // Send registration confirmation email (async, non-blocking)
    sendCPARegistrationConfirmation(registrationData).catch(err => {
      console.error('Email send error (non-fatal):', err.message);
    });

    // Track outreach conversion (async, non-blocking)
    if (registrationData.email) {
      outreachEngine.trackConversion(registrationData.email, result.rows[0]?.id, registrationData.ref).catch(err => {
        console.error('Outreach conversion tracking error (non-fatal):', err.message);
      });
    }

  } catch (error) {
    console.error('❌ CPA registration error:', error);
    res.status(500).json({ 
      error: 'Failed to process CPA registration',
      details: error.message 
    });
  }
});

// Database connection
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false
});

// An idle pooled client dropped by the server emits 'error' on the Pool; with no
// listener Node treats it as fatal and the process dies, taking every in-memory
// cron with it (Sentry NODE-F, 2026-07-19). The pool discards the dead client and
// hands out a fresh one on the next query, so log-and-continue is the correct scope.
pool.on('error', (err) => {
  console.error('[pg pool] idle client error:', err.message);
  if (process.env.SENTRY_DSN && typeof Sentry.captureException === 'function') {
    Sentry.captureException(err, { extra: { context: 'pg pool idle client' } });
  }
});

// Every rejected pool.query reports once to Sentry (code, constraint, sql prefix) and is
// re-thrown unchanged: the one chokepoint for DB failures, so a corrupt index or a schema
// drift announces itself instead of dying in a console.error or a swallowed catch
// (OPERATIONS.md 2026-10-05). 23505 is excluded: the claim and referral routes use it as flow.
wrapPoolQuery(pool, { sentry: process.env.SENTRY_DSN ? Sentry : null, label: 'pg' });

// Resend webhook health check: unauthenticated, mounted before any auth middleware.
// NOT the receiver. Returns freshness of the events table so a probe can tell
// whether real signed events are landing. The receiver still rejects unsigned POSTs.
app.locals.pgPool = pool;
const buildResendHealth = require('./routes/resend-health');
app.use(buildResendHealth(pool, {
  lastSendSql:  `SELECT MAX(sent_at) AS ts FROM outreach_emails WHERE sent_at IS NOT NULL`,
  lastEventSql: `SELECT GREATEST(MAX(delivered_at),MAX(opened_at),MAX(clicked_at),MAX(bounced_at),MAX(complained_at)) AS ts FROM outreach_emails`,
}));

// Initialize Outreach Engine
const outreachEngine = new OutreachEngine(pool);
outreachEngine.startQueueProcessor();

// Initialize CRM
const crm = new CRMService({ db: pool, professionalsTable: 'scraped_cpas', platform: 'accountants' });

const OUTREACH_FROM = 'Arthur Kostaras <connect@canadaaccountants.app>';
const sequenceEngine = new SequenceEngine({
  db: pool, professionalsTable: 'scraped_cpas', platform: 'accountants',
  sendEmail: (opts) => sendEmail({ ...opts, from: OUTREACH_FROM }),
  renderTemplate: (template, vars) => {
    let s = template;
    for (const [k, v] of Object.entries(vars)) s = s.replace(new RegExp(`\\{\\{${k}\\}\\}`, 'g'), v || '');
    return s;
  }
});

const crmIntelligence = new CRMIntelligence({
  db: pool, professionalsTable: 'scraped_cpas', platform: 'accountants', sendAlert: sendEmail
});

// Auto-migrate: create outreach tables + add missing columns
(async () => {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS outreach_campaigns (
        id SERIAL PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        type VARCHAR(50),
        subject_template TEXT,
        body_template TEXT,
        target_provinces TEXT[],
        target_cities TEXT[],
        daily_limit INTEGER DEFAULT 50,
        total_limit INTEGER DEFAULT 0,
        status VARCHAR(20) DEFAULT 'paused',
        total_queued INTEGER DEFAULT 0,
        total_sent INTEGER DEFAULT 0,
        total_delivered INTEGER DEFAULT 0,
        total_opened INTEGER DEFAULT 0,
        total_clicked INTEGER DEFAULT 0,
        total_bounced INTEGER DEFAULT 0,
        total_complained INTEGER DEFAULT 0,
        total_unsubscribed INTEGER DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS outreach_emails (
        id SERIAL PRIMARY KEY,
        campaign_id INTEGER NOT NULL,
        recipient_type VARCHAR(20) NOT NULL,
        recipient_id INTEGER NOT NULL,
        recipient_email VARCHAR(255) NOT NULL,
        recipient_name VARCHAR(500),
        resend_email_id VARCHAR(255),
        status VARCHAR(20) DEFAULT 'queued',
        rendered_subject TEXT,
        rendered_body TEXT,
        converted BOOLEAN DEFAULT FALSE,
        converted_at TIMESTAMP,
        retry_count INTEGER DEFAULT 0,
        unsubscribe_token TEXT,
        queued_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        sent_at TIMESTAMP,
        delivered_at TIMESTAMP,
        opened_at TIMESTAMP,
        clicked_at TIMESTAMP,
        bounced_at TIMESTAMP,
        complained_at TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS outreach_unsubscribes (
        id SERIAL PRIMARY KEY,
        email VARCHAR(255) NOT NULL UNIQUE,
        unsubscribe_token VARCHAR(255),
        reason TEXT,
        unsubscribed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);
    await pool.query(`ALTER TABLE outreach_emails ADD COLUMN IF NOT EXISTS converted BOOLEAN DEFAULT FALSE`);
    await pool.query(`ALTER TABLE outreach_emails ADD COLUMN IF NOT EXISTS converted_at TIMESTAMP`);
    await pool.query(`ALTER TABLE outreach_emails ADD COLUMN IF NOT EXISTS converted_user_id INTEGER`);
    await pool.query(`ALTER TABLE outreach_emails ADD COLUMN IF NOT EXISTS retry_count INTEGER DEFAULT 0`);
    await pool.query(`ALTER TABLE outreach_emails ADD COLUMN IF NOT EXISTS unsubscribe_token TEXT`);
    await pool.query(`ALTER TABLE outreach_emails ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP`);
    await pool.query(`ALTER TABLE outreach_emails ADD COLUMN IF NOT EXISTS sequence_number INTEGER DEFAULT 1`);
    await pool.query(`ALTER TABLE outreach_campaigns ADD COLUMN IF NOT EXISTS follow_up_delay_days INTEGER DEFAULT 5`);
    await pool.query(`ALTER TABLE outreach_campaigns ADD COLUMN IF NOT EXISTS max_sequence INTEGER DEFAULT 1`);
    await pool.query(`ALTER TABLE outreach_campaigns ADD COLUMN IF NOT EXISTS follow_up_subjects JSONB`);
    await pool.query(`ALTER TABLE outreach_campaigns ADD COLUMN IF NOT EXISTS subject_variants JSONB`);
    await pool.query(`ALTER TABLE outreach_campaigns ADD COLUMN IF NOT EXISTS send_type VARCHAR(10) DEFAULT 'cold'`);
    await pool.query(`ALTER TABLE outreach_campaigns ADD COLUMN IF NOT EXISTS superseded_by INTEGER`);
    // One-time: backfill total_queued to actual count (counter drift fix)
    try {
      const r = await pool.query(`
        UPDATE outreach_campaigns c
        SET total_queued = COALESCE(sub.cnt, 0)
        FROM (
          SELECT campaign_id, COUNT(*) AS cnt
          FROM outreach_emails
          WHERE status = 'queued'
          GROUP BY campaign_id
        ) sub
        WHERE c.id = sub.campaign_id AND c.total_queued != sub.cnt
      `);
      if (r.rowCount > 0) console.log(`[DB] Backfilled total_queued on ${r.rowCount} campaigns`);
      // Also reset campaigns with no queued rows (counter > 0 but actual = 0)
      const r2 = await pool.query(`
        UPDATE outreach_campaigns SET total_queued = 0
        WHERE total_queued > 0 AND id NOT IN (SELECT DISTINCT campaign_id FROM outreach_emails WHERE status = 'queued')
      `);
      if (r2.rowCount > 0) console.log(`[DB] Reset total_queued to 0 on ${r2.rowCount} empty campaigns`);
    } catch (e) { console.log('[DB] total_queued backfill:', e.message); }
    // One-time: re-enable role-based emails in demand-side (SME) campaigns
    try {
      const result = await pool.query(`
        UPDATE outreach_emails SET status = 'queued', updated_at = NOW()
        WHERE campaign_id IN (SELECT id FROM outreach_campaigns WHERE type IN ('sme', 'business', 'investor'))
          AND status = 'failed'
      `);
      if (result.rowCount > 0) console.log(`[DB] Re-enabled ${result.rowCount} role-based emails in demand-side campaigns`);
    } catch (e) { console.error('[DB] Role-based email re-enable error:', e.message); }
    await pool.query(`
      CREATE TABLE IF NOT EXISTS search_events (
        id SERIAL PRIMARY KEY,
        platform VARCHAR(20),
        city VARCHAR(100),
        province VARCHAR(50),
        specialty VARCHAR(150),
        timestamp TIMESTAMPTZ DEFAULT NOW(),
        session_id VARCHAR(100)
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_search_events_city_spec ON search_events (city, specialty, timestamp)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_search_events_ts ON search_events (timestamp)`);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS signal_emails (
        id SERIAL PRIMARY KEY,
        professional_id INTEGER NOT NULL,
        search_event_id INTEGER,
        email VARCHAR(255) NOT NULL,
        subject TEXT,
        sent_at TIMESTAMPTZ DEFAULT NOW(),
        opened_at TIMESTAMPTZ,
        clicked_at TIMESTAMPTZ,
        claimed_at TIMESTAMPTZ,
        resend_id VARCHAR(255)
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_signal_emails_prof ON signal_emails (professional_id, sent_at)`);

    // Match notifications table for claimed professional alerts
    await pool.query(`
      CREATE TABLE IF NOT EXISTS match_notifications (
        id SERIAL PRIMARY KEY,
        professional_id INTEGER NOT NULL,
        search_event_id INTEGER,
        searcher_city VARCHAR(100),
        searcher_specialty VARCHAR(150),
        searcher_type VARCHAR(50) DEFAULT 'business',
        email VARCHAR(255),
        sent_at TIMESTAMPTZ DEFAULT NOW(),
        opened_at TIMESTAMPTZ,
        clicked_at TIMESTAMPTZ
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_match_notif_prof ON match_notifications (professional_id, sent_at)`);

    // Tag re-engagement campaigns as warm
    await pool.query(`UPDATE outreach_campaigns SET send_type = 'warm' WHERE (send_type IS NULL OR send_type = 'cold') AND name ILIKE '%re-engagement%'`);
    await pool.query(`ALTER TABLE outreach_emails ADD COLUMN IF NOT EXISTS variant_index INTEGER DEFAULT 0`);
    try {
      await pool.query(`ALTER TABLE friction_matches ADD COLUMN IF NOT EXISTS lead_status VARCHAR(20) DEFAULT 'new_lead'`);
      await pool.query(`ALTER TABLE friction_matches ADD COLUMN IF NOT EXISTS status_updated_at TIMESTAMPTZ`);
      await pool.query(`ALTER TABLE friction_matches ADD COLUMN IF NOT EXISTS advisor_response VARCHAR(20)`);
      await pool.query(`ALTER TABLE friction_matches ADD COLUMN IF NOT EXISTS outcome VARCHAR(20)`);
      await pool.query(`ALTER TABLE friction_matches ADD COLUMN IF NOT EXISTS outcome_notes TEXT`);
      await pool.query(`ALTER TABLE friction_matches ADD COLUMN IF NOT EXISTS professional_notified_at TIMESTAMPTZ`);
    } catch (e) { console.error('[Migration] Lead status columns:', e.message); }
    try {
      await pool.query(`ALTER TABLE client_profiles ADD COLUMN IF NOT EXISTS timeline VARCHAR(50)`);
    } catch (e) { console.error('[Migration] client_profiles.timeline column:', e.message); }
    await pool.query(`
      CREATE TABLE IF NOT EXISTS email_validations (
        id SERIAL PRIMARY KEY,
        email VARCHAR(255) NOT NULL UNIQUE,
        status VARCHAR(50),
        sub_status VARCHAR(100),
        validated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    console.log('[Migration] Outreach email columns + email_validations table verified');

    // Seed Tax Season Campaign (C8) — scheduled for April 14, 2026
    try {
      const existing = await pool.query("SELECT id FROM outreach_campaigns WHERE name = 'Tax Season CPA Campaign'");
      if (existing.rows.length === 0) {
        await pool.query(`
          INSERT INTO outreach_campaigns (name, type, subject_template, body_template, daily_limit, total_limit, status, send_type, created_at)
          VALUES (
            'Tax Season CPA Campaign',
            'cpa',
            '{{cpa_name}}, tax season is when clients search for a new CPA — is your profile ready?',
            '<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head><body style="margin:0;padding:0;background-color:#f4f4f7;font-family:Arial,sans-serif;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f4f4f7;"><tr><td align="center" style="padding:32px 16px;"><table role="presentation" width="600" cellpadding="0" cellspacing="0" style="background-color:#ffffff;border-radius:8px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,0.06);"><tr><td style="background:linear-gradient(135deg,#2563eb 0%,#1e3a8a 100%);padding:28px 40px;text-align:center;"><h1 style="margin:0;color:#ffffff;font-size:22px;font-weight:700;">CanadaAccountants</h1><p style="margin:6px 0 0;color:rgba(255,255,255,0.85);font-size:13px;">AI-Powered CPA-Client Matching</p></td></tr><tr><td style="padding:36px 40px;"><p style="margin:0 0 18px;color:#1a1a1a;font-size:15px;line-height:1.7;">Hi {{first_name}},</p><p style="margin:0 0 18px;color:#333;font-size:15px;line-height:1.7;">April 30 is 16 days away. Right now, Canadians searching for a CPA are finding profiles on CanadaAccountants &mdash; but yours is unclaimed.</p><p style="margin:0 0 18px;color:#333;font-size:15px;line-height:1.7;">We already built your AI profile. Your SEO score is ??/100. Claimed CPAs in {{city}} are showing up in searches today.</p><p style="margin:0 0 24px;color:#333;font-size:15px;line-height:1.7;">Takes 30 seconds to claim before tax season ends.</p><table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 28px;"><tr><td style="background:linear-gradient(135deg,#2563eb,#1e3a8a);border-radius:6px;padding:14px 36px;"><a href="https://canadaaccountants.app/profile?id={{recipient_id}}" style="color:#fff;text-decoration:none;font-size:16px;font-weight:600;">Claim Before April 30 &rarr;</a></td></tr></table></td></tr><tr><td style="padding:20px 40px;border-top:1px solid #eee;background:#fafafa;"><p style="margin:0;color:#999;font-size:11px;text-align:center;"><a href="{{unsubscribe_url}}" style="color:#999;text-decoration:underline;">Unsubscribe</a> &middot; &copy; 2026 CanadaAccountants.app</p></td></tr></table></td></tr></table></body></html>',
            300,
            NULL,
            'scheduled',
            'cold',
            NOW()
          )
        `);
        console.log('[Campaign] Tax Season CPA Campaign (C8) seeded — scheduled for Apr 14');
      }
    } catch (e) { console.log('[Campaign] Tax season seed:', e.message); }

  } catch (err) {
    console.error('[Migration] Column migration error (non-fatal):', err.message);
  }
})();

// Auto-migrate: referral system + profile claiming
(async () => {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS referrals (
        id SERIAL PRIMARY KEY,
        referrer_id INTEGER NOT NULL,
        referee_email VARCHAR(255) NOT NULL,
        referee_name VARCHAR(255),
        referee_firm VARCHAR(255),
        status VARCHAR(20) DEFAULT 'pending',
        referral_code VARCHAR(50) UNIQUE NOT NULL,
        created_at TIMESTAMP DEFAULT NOW(),
        converted_at TIMESTAMP,
        UNIQUE(referrer_id, referee_email)
      );
      ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_credits INTEGER DEFAULT 0;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS referred_by INTEGER;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_code VARCHAR(50);
    `);
    // Profile claiming columns on scraped_cpas
    await pool.query(`
      ALTER TABLE scraped_cpas ADD COLUMN IF NOT EXISTS claimed_by INTEGER;
      ALTER TABLE scraped_cpas ADD COLUMN IF NOT EXISTS claim_status VARCHAR(20) DEFAULT 'unclaimed';
      ALTER TABLE scraped_cpas ADD COLUMN IF NOT EXISTS claim_token VARCHAR(100);
      ALTER TABLE scraped_cpas ADD COLUMN IF NOT EXISTS claim_requested_at TIMESTAMP;
    `);
    // CASL compliance: consent basis tracking and first contact timestamp
    await pool.query(`ALTER TABLE scraped_cpas ADD COLUMN IF NOT EXISTS consent_basis VARCHAR(50) DEFAULT 'professional_directory'`);
    await pool.query(`ALTER TABLE scraped_cpas ADD COLUMN IF NOT EXISTS first_contacted_at TIMESTAMP`);
    await pool.query(`ALTER TABLE scraped_cpas ADD COLUMN IF NOT EXISTS founding_member BOOLEAN DEFAULT FALSE`);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS founding_member_emails (
        id SERIAL PRIMARY KEY,
        professional_id INTEGER NOT NULL,
        email VARCHAR(255) NOT NULL,
        sent_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    // CBE referrals audit trail — claimed CPAs refer their clients to canadabusinessexits.app
    await pool.query(`
      CREATE TABLE IF NOT EXISTS cbe_referrals (
        id BIGSERIAL PRIMARY KEY,
        cpa_user_id INTEGER NOT NULL,
        cpa_profile_id INTEGER,
        client_email VARCHAR(255) NOT NULL,
        client_first_name VARCHAR(100),
        client_last_name VARCHAR(100),
        client_company VARCHAR(255),
        client_industry VARCHAR(100),
        client_province VARCHAR(50),
        revenue_range VARCHAR(50),
        referring_note TEXT,
        cbe_sme_id INTEGER,
        was_new BOOLEAN,
        cbe_response_status INTEGER,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_cbe_referrals_cpa_user_id ON cbe_referrals(cpa_user_id)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_cbe_referrals_client_email ON cbe_referrals(client_email)`);
    // Evidence log for the webinar-invite message class (dark; see services/webinar-invite.js).
    // Every real send of webinar_invite_ai_for_cpas_v1 writes one row: CASL basis + evidence
    // pointer + template hash + Resend id. Dry runs log to console only, never here.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS webinar_invite_log (
        id BIGSERIAL PRIMARY KEY,
        email VARCHAR(255) NOT NULL,
        message_class VARCHAR(64) NOT NULL,
        casl_basis VARCHAR(16) NOT NULL CHECK (casl_basis IN ('express', 'ebr')),
        evidence_ref TEXT NOT NULL,
        template_hash VARCHAR(16) NOT NULL,
        resend_email_id VARCHAR(64),
        sent_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_webinar_invite_log_email ON webinar_invite_log(email)`);
    // Lightweight CRM — unified Leads admin view (mirrors INV/CBE pattern)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS manual_leads (
        id BIGSERIAL PRIMARY KEY,
        name VARCHAR(255), email VARCHAR(255), phone VARCHAR(50),
        source VARCHAR(100), subject VARCHAR(255), message TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS lead_status (
        id BIGSERIAL PRIMARY KEY,
        lead_type VARCHAR(50) NOT NULL,
        lead_id BIGINT NOT NULL,
        status VARCHAR(50) NOT NULL DEFAULT 'new',
        notes TEXT,
        last_action_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE (lead_type, lead_id)
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_lead_status_status ON lead_status(status, last_action_at DESC NULLS LAST)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_lead_status_last_action ON lead_status(last_action_at DESC NULLS LAST)`);
    console.log('[Migration] Referral + claim + CASL + founding_member + cbe_referrals + lead_status columns verified');

  } catch (err) {
    console.error('[Migration] Referral/claim migration error (non-fatal):', err.message);
  }

  try {
    await crm.migrate();
    await crm.backfill();
    await crmIntelligence.migrate();
  } catch (err) {
    console.error('[CRM] Migration error:', err.message);
  }

  // Add generated_bio column for SEO profile pages
  try {
    await pool.query(`ALTER TABLE scraped_cpas ADD COLUMN IF NOT EXISTS generated_bio TEXT`);
    await pool.query(`ALTER TABLE cpa_profiles ADD COLUMN IF NOT EXISTS subscription_tier VARCHAR(50)`);
    await pool.query(`ALTER TABLE cpa_profiles ADD COLUMN IF NOT EXISTS subscription_status VARCHAR(50)`);
    await pool.query(`ALTER TABLE cpa_profiles ADD COLUMN IF NOT EXISTS founding_member BOOLEAN DEFAULT false`);

    // Client search requests table (for matching analytics)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS client_search_requests (
        id SERIAL PRIMARY KEY,
        email VARCHAR(255),
        name VARCHAR(200),
        phone VARCHAR(50),
        province VARCHAR(50),
        city VARCHAR(100),
        specialization VARCHAR(150),
        matched_count INTEGER DEFAULT 0,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    // Client profiles table (6-factor matching)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS client_profiles (
        id SERIAL PRIMARY KEY,
        user_id INTEGER,
        service_type VARCHAR(100),
        business_size VARCHAR(50),
        budget_range VARCHAR(50),
        fee_preference VARCHAR(50),
        province VARCHAR(50),
        city VARCHAR(100),
        meeting_preference VARCHAR(20),
        contact_name VARCHAR(200),
        contact_email VARCHAR(255),
        contact_phone VARCHAR(50),
        total_matches INTEGER DEFAULT 0,
        successful_matches INTEGER DEFAULT 0,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    // Matches table (6-factor matching)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS matches (
        id SERIAL PRIMARY KEY,
        cpa_profile_id INTEGER,
        client_profile_id INTEGER,
        overall_score DECIMAL(5,2),
        specialization_score DECIMAL(5,2),
        client_size_score DECIMAL(5,2),
        fee_score DECIMAL(5,2),
        regulatory_score DECIMAL(5,2),
        geographic_score DECIMAL(5,2),
        availability_score DECIMAL(5,2),
        algorithm_version VARCHAR(10) DEFAULT 'v1.0',
        match_factors JSONB,
        status VARCHAR(20) DEFAULT 'pending',
        cpa_responded_at TIMESTAMPTZ,
        client_responded_at TIMESTAMPTZ,
        expires_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS profile_visits (
        id SERIAL PRIMARY KEY,
        profile_id INTEGER NOT NULL,
        visited_at TIMESTAMPTZ DEFAULT NOW(),
        visitor_ip VARCHAR(50),
        notified BOOLEAN DEFAULT false
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS ab_test_results (
        id SERIAL PRIMARY KEY,
        variant VARCHAR(1) NOT NULL,
        page_load_at TIMESTAMPTZ DEFAULT NOW(),
        form_completed_at TIMESTAMPTZ,
        professional_id INTEGER,
        platform VARCHAR(20) DEFAULT 'accountants'
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS organic_claim_attempts (
        id SERIAL PRIMARY KEY,
        cpa_id INTEGER NOT NULL,
        email VARCHAR(255),
        name VARCHAR(255),
        visitor_ip VARCHAR(50),
        user_agent TEXT,
        source_page VARCHAR(120),
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_ab_test_variant ON ab_test_results (variant, form_completed_at)`);

    // Founder outreach log: tracks personal founder emails sent by Arthur to warm candidates
    await pool.query(`
      CREATE TABLE IF NOT EXISTS founder_outreach_log (
        id SERIAL PRIMARY KEY,
        recipient_email VARCHAR(255) NOT NULL,
        recipient_name VARCHAR(255),
        platform VARCHAR(20),
        sent_at TIMESTAMPTZ DEFAULT NOW(),
        resend_id VARCHAR(100),
        replied BOOLEAN DEFAULT FALSE
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_founder_outreach_log_email ON founder_outreach_log (recipient_email, sent_at)`);
    // Batch send endpoint (routes/founder-outreach-send.js) logs subject + status
    await pool.query(`ALTER TABLE founder_outreach_log ADD COLUMN IF NOT EXISTS subject TEXT`);
    await pool.query(`ALTER TABLE founder_outreach_log ADD COLUMN IF NOT EXISTS status VARCHAR(30)`);

    // Inbound mail ingestion (Section 4.0 of campaign brief v1.7)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS inbound_messages (
        id SERIAL PRIMARY KEY,
        platform VARCHAR(10) NOT NULL,
        from_email TEXT NOT NULL,
        to_email TEXT NOT NULL,
        subject TEXT,
        body_text TEXT NOT NULL DEFAULT '',
        body_html TEXT,
        message_id TEXT NOT NULL,
        received_at TIMESTAMPTZ NOT NULL,
        ingested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        classification_status VARCHAR(20) NOT NULL DEFAULT 'pending'
          CHECK (classification_status IN ('pending','classified','manual_review','suppressed')),
        classification_decision VARCHAR(20)
          CHECK (classification_decision IS NULL OR classification_decision IN ('breakdown','unsubscribe','touch7_in','touch7_out','manual')),
        processed_at TIMESTAMPTZ
      )
    `);
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_inbound_messages_message_id ON inbound_messages(message_id)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_inbound_messages_pending ON inbound_messages(received_at) WHERE classification_status = 'pending'`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_inbound_messages_received_at ON inbound_messages(received_at)`);

    // Polling cron status (single-row, ACC-only)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS inbound_poll_status (
        id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
        last_poll_at TIMESTAMPTZ,
        last_poll_status VARCHAR(20),
        last_poll_message_count INTEGER DEFAULT 0,
        last_poll_error TEXT,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await pool.query(`INSERT INTO inbound_poll_status (id) VALUES (1) ON CONFLICT (id) DO NOTHING`);

    // Breakdown auto-reply queue (Section 4.1 of campaign brief v1.7)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS breakdown_replies (
        id SERIAL PRIMARY KEY,
        recipient_email TEXT NOT NULL,
        platform VARCHAR(10) NOT NULL,
        inbound_message_id INTEGER,
        replied_at TIMESTAMPTZ NOT NULL,
        status VARCHAR(30) NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending','sent','manual_review','suppressed','failed','pending_arthur_approval','rate_limited')),
        breakdown_sent_at TIMESTAMPTZ,
        breakdown_payload_hash TEXT,
        breakdown_payload JSONB,
        failure_reason TEXT,
        sent_resend_id TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_breakdown_replies_recipient_platform ON breakdown_replies(recipient_email, platform)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_breakdown_replies_status ON breakdown_replies(status, created_at)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_breakdown_replies_pending_old ON breakdown_replies(replied_at) WHERE status = 'pending' AND breakdown_sent_at IS NULL`);

    // Section 4.7 of campaign brief v1.7 — DB schema additions for the multi-touch
    // outreach campaign. Founding-cohort config, email-template store, sequence
    // pause/close ledgers, and founding-joiners log. Per-platform initial rows
    // inserted with ON CONFLICT DO NOTHING so re-deploy is idempotent.

    // founding_cohort_config — one row per platform. Source of truth for caps,
    // current count, pricing-lock months, and CBE success-fee rate (v1.4 amend).
    await pool.query(`
      CREATE TABLE IF NOT EXISTS founding_cohort_config (
        platform VARCHAR(10) PRIMARY KEY CHECK (platform IN ('acc','law','inv','cbe')),
        cap INTEGER NOT NULL,
        current_count INTEGER NOT NULL DEFAULT 0,
        pricing_lock_months INTEGER NOT NULL DEFAULT 24,
        success_fee_pct NUMERIC(5,2),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await pool.query(`
      INSERT INTO founding_cohort_config (platform, cap, success_fee_pct)
      VALUES ('acc', 50, NULL)
      ON CONFLICT (platform) DO NOTHING
    `);

    // email_template — keyed by (platform, sequence, touch_number, variant).
    // Lets copy be revised without code deploys (v1.7 Section 4.7).
    await pool.query(`
      CREATE TABLE IF NOT EXISTS email_template (
        id SERIAL PRIMARY KEY,
        platform VARCHAR(10) NOT NULL CHECK (platform IN ('acc','law','inv','cbe')),
        sequence VARCHAR(50) NOT NULL,
        touch_number INTEGER NOT NULL,
        variant VARCHAR(20) NOT NULL DEFAULT 'default',
        subject_a TEXT,
        subject_b TEXT,
        body_text TEXT,
        body_html TEXT,
        is_lite BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_email_template_key ON email_template(platform, sequence, touch_number, variant)`);

    // sequence_pause — deliverability-gate kill switch (v1.7 Section 4.5).
    // Manual unpause required by Arthur — no auto-resume.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS sequence_pause (
        id SERIAL PRIMARY KEY,
        platform VARCHAR(10) NOT NULL CHECK (platform IN ('acc','law','inv','cbe')),
        sequence VARCHAR(50),
        paused_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        pause_reason TEXT,
        paused_by VARCHAR(50) NOT NULL DEFAULT 'manual',
        unpaused_at TIMESTAMPTZ,
        unpaused_by VARCHAR(50)
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_sequence_pause_active ON sequence_pause(platform, sequence) WHERE unpaused_at IS NULL`);

    // sequence_closure_log — Touch 7 auto-close audit trail (v1.7 Section 4.2).
    await pool.query(`
      CREATE TABLE IF NOT EXISTS sequence_closure_log (
        id SERIAL PRIMARY KEY,
        platform VARCHAR(10) NOT NULL CHECK (platform IN ('acc','law','inv','cbe')),
        recipient_email TEXT NOT NULL,
        sequence VARCHAR(50),
        closed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        closure_reason VARCHAR(50) NOT NULL,
        last_touch_number INTEGER,
        last_touch_sent_at TIMESTAMPTZ
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_sequence_closure_log_recipient ON sequence_closure_log(recipient_email, platform)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_sequence_closure_log_closed_at ON sequence_closure_log(closed_at)`);

    // founding_cohort_joiners — Touch 5 conditional ship (v1.7 Section 4.4).
    // Logs each founding-cohort activation. Used by sequence runner to gate Touch 5
    // on "≥3 joiners in past 7 days AND ≥1 verifiable routing".
    await pool.query(`
      CREATE TABLE IF NOT EXISTS founding_cohort_joiners (
        id SERIAL PRIMARY KEY,
        platform VARCHAR(10) NOT NULL CHECK (platform IN ('acc','law','inv','cbe')),
        recipient_email TEXT NOT NULL,
        joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        province VARCHAR(50),
        UNIQUE(platform, recipient_email)
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_founding_cohort_joiners_recent ON founding_cohort_joiners(platform, joined_at)`);

    // v2 supply-side sequence enrollments (Section 4.4 of campaign brief v1.7).
    await pool.query(`
      CREATE TABLE IF NOT EXISTS v2_supply_enrollments (
        id SERIAL PRIMARY KEY,
        recipient_id INTEGER NOT NULL,
        recipient_email TEXT NOT NULL,
        platform VARCHAR(10) NOT NULL CHECK (platform IN ('acc','law','inv','cbe')),
        sequence_name VARCHAR(50) NOT NULL,
        current_step INTEGER NOT NULL DEFAULT 0,
        next_send_at TIMESTAMPTZ,
        ab_cohort VARCHAR(2),
        enrolled_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        completed_at TIMESTAMPTZ,
        exit_reason VARCHAR(50),
        last_touch_sent_at TIMESTAMPTZ,
        last_touch_resend_id TEXT,
        metadata JSONB,
        UNIQUE(recipient_id, platform, sequence_name)
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_v2_supply_due ON v2_supply_enrollments(next_send_at) WHERE completed_at IS NULL AND next_send_at IS NOT NULL`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_v2_supply_email ON v2_supply_enrollments(recipient_email, platform)`);
    // Defense in depth: prevent duplicate-email enrollments at the DB level.
    // Same inbox should never receive the same sequence twice on the same platform.
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_v2_supply_email_platform_seq ON v2_supply_enrollments (LOWER(recipient_email), platform, sequence_name)`);

    console.log('[Migration] generated_bio + profile_visits + ab_test_results + founder_outreach_log + inbound_messages + inbound_poll_status + breakdown_replies + founding_cohort_config + email_template + sequence_pause + sequence_closure_log + founding_cohort_joiners + v2_supply_enrollments verified');
  } catch (err) {
    console.error('[Migration] generated_bio migration error (non-fatal):', err.message);
  }

  // Profile disputes (migrations/005-profile-disputes.sql): dispute_pending +
  // removed_at on scraped_cpas and the profile_disputes table. The public
  // profile, sitemap, directory, and search queries all reference these two
  // columns, so a failure here is loud: every one of those routes would 500.
  try {
    await profileDisputes.ensureSchema(pool);
    console.log('[Migration] profile_disputes + scraped_cpas.dispute_pending/removed_at verified');
  } catch (err) {
    console.error('[Migration] profile_disputes migration FAILED (public profile routes will error until fixed):', err.message);
  }

  // Profile delivery tier (migrations/006-static-page-tier.sql): scraped_cpas.static_page_at
  // says whether an indexable row's canonical URL is the static /profile/{id}/ file or the
  // SPA /profile?id= form. Read by the profile API, the sitemap route and every directory
  // listing through utils/profile-indexability.js, so a failure here is loud too.
  try {
    await pool.query(`ALTER TABLE scraped_cpas ADD COLUMN IF NOT EXISTS static_page_at TIMESTAMPTZ`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_scraped_cpas_static_page ON scraped_cpas (id) WHERE static_page_at IS NOT NULL`);
    console.log('[Migration] scraped_cpas.static_page_at verified');
  } catch (err) {
    console.error('[Migration] static_page_at migration FAILED (profile routes will error until fixed):', err.message);
  }

  // Profile suppression list (migrations/007-profile-suppressions.sql): a BEFORE INSERT
  // trigger on scraped_cpas that drops any new row matching a removed person (permit number,
  // email, or name + province) and logs it to profile_suppression_hits. sme-intelligence-backend
  // writes to this same instance, so the trigger covers every scraper and import path.
  try {
    // fs/path required here: server.js does not import them at top level (the first deploy failed with "fs is not defined").
    await pool.query(require('fs').readFileSync(require('path').join(__dirname, 'migrations', '007-profile-suppressions.sql'), 'utf8'));
    console.log('[Migration] profile_suppressions + trg_ps_block_suppressed_cpa verified');
  } catch (err) {
    console.error('[Migration] profile_suppressions migration FAILED (removed profiles can be re-scraped until fixed):', err.message);
  }

  // Suppression entries for removal requests, keyed by profile id so no personal data lives in
  // the code. Each entry is built from the removed scraped_cpas row (name keys both orders,
  // permit number, row emails). Idempotent: ON CONFLICT DO NOTHING on (name_key, province).
  // The self-check asks ps_find_suppression() whether a new row with the same name, in either
  // order, would be blocked, and logs the answer; it writes nothing.
  //   48509: delisting request relayed by Arthur, 2026-11-23 (OPERATIONS.md, ACC privacy removal).
  const SUPPRESSED_PROFILE_IDS = [{ id: 48509, ref: '2026-11-23/1' }];
  for (const s of SUPPRESSED_PROFILE_IDS) {
    try {
      const ins = await pool.query(
        `INSERT INTO profile_suppressions
           (subject_ref, removed_profile_id, removed_profile_ids, registry_id, first_name, last_name,
            name_key, name_key_rev, province_code, emails, reason, request_source, requested_at, removed_at, notes)
         SELECT $2, id, ARRAY[id], NULLIF(btrim(permit_number), ''), first_name, last_name,
                ps_name_key(COALESCE(first_name, '') || COALESCE(last_name, '')),
                ps_name_key(COALESCE(last_name, '') || COALESCE(first_name, '')),
                ps_province_code(province),
                ARRAY(SELECT DISTINCT lower(btrim(e)) FROM unnest(ARRAY[email, enriched_email]) e
                       WHERE e IS NOT NULL AND btrim(e) <> ''),
                'removal_request', 'arthur', COALESCE(removed_at, NOW()), removed_at, $3
           FROM scraped_cpas WHERE id = $1 AND removed_at IS NOT NULL
         ON CONFLICT DO NOTHING`,
        [s.id, s.ref, `ACC profile ${s.id} delisting request`]
      );
      const chk = await pool.query(
        `SELECT
           (SELECT COUNT(*)::int FROM profile_suppressions WHERE removed_profile_id = $1) AS entries,
           (SELECT matched_on FROM ps_find_suppression(p.first_name, p.last_name, p.full_name, p.province, NULL, NULL, NULL)) AS same_name,
           (SELECT matched_on FROM ps_find_suppression(p.last_name, p.first_name,
               COALESCE(p.last_name, '') || ', ' || COALESCE(p.first_name, ''), p.province, NULL, NULL, NULL)) AS reversed_name
         FROM scraped_cpas p WHERE p.id = $1`,
        [s.id]
      );
      const c = chk.rows[0] || {};
      const ok = c.entries >= 1 && !!c.same_name && !!c.reversed_name;
      console.log(`[Suppression] profile ${s.id}: inserted=${ins.rowCount} entries=${c.entries} same_name_blocked=${!!c.same_name} reversed_name_blocked=${!!c.reversed_name} -> ${ok ? 'VERIFIED' : 'NOT VERIFIED'}`);
    } catch (err) {
      console.error(`[Suppression] profile ${s.id} entry FAILED (can be re-scraped until fixed):`, err.message);
    }
  }

  // cpa_subscriptions.cpa_profile_id was VARCHAR(255) in production until 2026-09-07, when
  // the flag-gated retype (PR #37) ran it to INTEGER. Comparisons against a profile id stay
  // text-on-both-sides; tests/cpa-subscriptions-cpa-profile-id.test.js.

  // Seed core sequences (creates new or updates existing with new steps)
  try {
    const existing = await sequenceEngine.getSequences();
    const seqMap = {};
    for (const s of existing) {
      const steps = typeof s.steps === 'string' ? JSON.parse(s.steps) : s.steps;
      seqMap[s.name] = { id: s.id, stepCount: steps.length };
    }

    const engagedSteps = [
          {
            delay_days: 1,
            subject_line: '{{first_name}}, your profile is still unclaimed',
            body_template: `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="max-width:600px;margin:0 auto;background:#ffffff;">
<tr><td style="background:linear-gradient(135deg,#2563eb 0%,#1e3a8a 100%);padding:28px 24px;color:#ffffff;font-family:Arial,sans-serif;">
<h1 style="margin:0;font-size:22px;font-weight:600;">CanadaAccountants</h1>
</td></tr>
<tr><td style="padding:28px 24px;font-family:Arial,sans-serif;color:#111;line-height:1.6;font-size:15px;">
<p>Hi {{first_name}},</p>
<p>You took a look at your profile the other day but didn't finish claiming it. No pressure — just a quick nudge in case it slipped your mind.</p>
<p>It's something you started. Two minutes wraps it up.</p>
<p style="text-align:center;margin:28px 0;"><a href="{{claim_url}}" style="display:inline-block;background:#2563eb;color:#fff;padding:14px 32px;border-radius:6px;text-decoration:none;font-weight:600;font-size:15px;">Claim Your Profile</a></p>
<p style="color:#888;font-size:13px;">Takes under 2 minutes. No cost, no obligation.</p>
</td></tr>
<tr><td style="background:#f5f5f5;padding:16px 24px;font-family:Arial,sans-serif;color:#999;font-size:11px;text-align:center;">
CanadaAccountants.app | Toronto, ON, Canada<br><a href="{{unsubscribe_url}}" style="color:#999;">Unsubscribe</a>
</td></tr>
</table>`
          },
          {
            delay_days: 4,
            subject_line: '{{first_name}}, {{social_proof_short}} have already claimed',
            body_template: `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="max-width:600px;margin:0 auto;background:#ffffff;">
<tr><td style="background:linear-gradient(135deg,#2563eb 0%,#1e3a8a 100%);padding:28px 24px;color:#ffffff;font-family:Arial,sans-serif;">
<h1 style="margin:0;font-size:22px;font-weight:600;">CanadaAccountants</h1>
</td></tr>
<tr><td style="padding:28px 24px;font-family:Arial,sans-serif;color:#111;line-height:1.6;font-size:15px;">
<p>Hi {{first_name}},</p>
<p><strong>{{social_proof_line}}</strong> have already claimed their profiles on CanadaAccountants. Momentum is building.</p>
<p>Don't be the one who misses out while peers in your market get the visibility.</p>
<p style="text-align:center;margin:28px 0;"><a href="{{claim_url}}" style="display:inline-block;background:#2563eb;color:#fff;padding:14px 32px;border-radius:6px;text-decoration:none;font-weight:600;font-size:15px;">Claim Before More Do</a></p>
<p style="color:#888;font-size:13px;">Two minutes. Free. Yours to control.</p>
</td></tr>
<tr><td style="background:#f5f5f5;padding:16px 24px;font-family:Arial,sans-serif;color:#999;font-size:11px;text-align:center;">
CanadaAccountants.app | Toronto, ON, Canada<br><a href="{{unsubscribe_url}}" style="color:#999;">Unsubscribe</a>
</td></tr>
</table>`
          },
          {
            delay_days: 7,
            subject_line: 'Final notice: we\'ll stop sending these reminders',
            body_template: `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="max-width:600px;margin:0 auto;background:#ffffff;">
<tr><td style="background:linear-gradient(135deg,#2563eb 0%,#1e3a8a 100%);padding:28px 24px;color:#ffffff;font-family:Arial,sans-serif;">
<h1 style="margin:0;font-size:22px;font-weight:600;">CanadaAccountants</h1>
</td></tr>
<tr><td style="padding:28px 24px;font-family:Arial,sans-serif;color:#111;line-height:1.6;font-size:15px;">
<p>Hi {{first_name}},</p>
<p>This is the last email about this.</p>
<p>If you don't claim within the next few days, <strong>we'll stop sending these reminders</strong>. Your listing will remain as basic public-record info only.</p>
<p>You can always come back later — the profile won't disappear. After this, you'll only hear from us if a client actually matches you.</p>
<p style="text-align:center;margin:28px 0;"><a href="{{claim_url}}" style="display:inline-block;background:#2563eb;color:#fff;padding:14px 32px;border-radius:6px;text-decoration:none;font-weight:600;font-size:15px;">Claim Before Reverting</a></p>
</td></tr>
<tr><td style="background:#f5f5f5;padding:16px 24px;font-family:Arial,sans-serif;color:#999;font-size:11px;text-align:center;">
CanadaAccountants.app | Toronto, ON, Canada<br><a href="{{unsubscribe_url}}" style="color:#999;">Unsubscribe</a>
</td></tr>
</table>`
          }
    ];
    if (!seqMap['Engaged No-Claim']) {
      await sequenceEngine.createSequence({
        name: 'Engaged No-Claim',
        description: '3-touch, 7-day re-engagement sequence for CPAs who clicked through to the claim page but didn\'t finish.',
        triggerStatus: 'engaged',
        steps: engagedSteps,
        active: true
      });
      console.log('[CRM] Seeded sequence: Engaged No-Claim');
    } else if (seqMap['Engaged No-Claim'].stepCount !== engagedSteps.length) {
      await sequenceEngine.updateSequence(seqMap['Engaged No-Claim'].id, { steps: engagedSteps });
      console.log('[CRM] Updated sequence: Engaged No-Claim (' + seqMap['Engaged No-Claim'].stepCount + ' → ' + engagedSteps.length + ' steps)');
    }

    const cacEngagedSteps = [
      {
        delay_days: 1,
        subject_line: 'You looked at the math. Here\'s what happens when you claim.',
        body_template: `<div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;color:#222;line-height:1.65;font-size:15px;">
<p>Hi {{first_name}},</p>
<p>You clicked through on the client acquisition cost email yesterday. That tells me you're thinking about practice economics, not just marketing.</p>
<p>Here's what claiming your profile actually unlocks:</p>
<ul style="margin:16px 0;">
<li><strong>AI Bio Generator</strong> — creates a polished professional bio from your credentials in seconds</li>
<li><strong>Profile SEO Score</strong> — shows how you rank and what to improve</li>
<li><strong>Client Matching</strong> — claiming makes you matchable to client requests in your area</li>
</ul>
<p>Takes 30 seconds:</p>
<p style="margin:20px 0;text-align:center;">
  <a href="{{claim_url}}" style="display:inline-block;background:linear-gradient(135deg,#2563eb,#1e3a8a);color:#fff;text-decoration:none;padding:12px 28px;border-radius:6px;font-weight:600;">Claim Your Profile &rarr;</a>
</p>
<p style="margin-top:24px;">Arthur Kostaras<br>Founder, CanadaAccountants.app</p>
</div>
<p style="color:#999;font-size:11px;">CanadaAccountants | <a href="{{unsubscribe_url}}">Unsubscribe</a></p>`
      },
      {
        delay_days: 4,
        subject_line: '{{social_proof_short}} in {{province}} have already claimed',
        body_template: `<div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;color:#222;line-height:1.65;font-size:15px;">
<p>Hi {{first_name}},</p>
<p>{{social_proof_line}} have already claimed their profiles on CanadaAccountants.</p>
<p>{{featured_professional}}</p>
<p>Claimed profiles are matchable to client requests and carry a registry-checked badge that clients look for when choosing a CPA.</p>
<p>The difference between claimed and unclaimed is who controls what clients see when they search your name.</p>
<p style="margin:20px 0;text-align:center;">
  <a href="{{claim_url}}" style="display:inline-block;background:linear-gradient(135deg,#2563eb,#1e3a8a);color:#fff;text-decoration:none;padding:12px 28px;border-radius:6px;font-weight:600;">Claim Your Profile &rarr;</a>
</p>
<p style="margin-top:24px;">Arthur Kostaras<br>Founder, CanadaAccountants.app</p>
</div>
<p style="color:#999;font-size:11px;">CanadaAccountants | <a href="{{unsubscribe_url}}">Unsubscribe</a></p>`
      },
      {
        delay_days: 7,
        subject_line: '{{first_name}}, your profile is live whether you claim it or not',
        body_template: `<div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;color:#222;line-height:1.65;font-size:15px;">
<p>Hi {{first_name}},</p>
<p>This is my last note about your profile on CanadaAccountants.</p>
<p>Your listing is public right now — built from your CPA directory registration. Anyone searching for a CPA in {{province}} can see it.</p>
<p>The question isn't whether you want a profile. You already have one. The question is whether you want to control what it says.</p>
<p>See what's currently public:</p>
<p style="margin:20px 0;text-align:center;">
  <a href="{{profile_url}}" style="display:inline-block;background:#333;color:#fff;text-decoration:none;padding:12px 28px;border-radius:6px;font-weight:600;">View My Current Profile &rarr;</a>
</p>
<p>If you want to update it, claim it, or remove it entirely, reply to this email. I handle every request personally.</p>
<p style="margin-top:24px;">Arthur Kostaras<br>Founder, CanadaAccountants.app<br><a href="mailto:arthur@negotiateandwin.com">arthur@negotiateandwin.com</a></p>
</div>
<p style="color:#999;font-size:11px;">CanadaAccountants | <a href="{{unsubscribe_url}}">Unsubscribe</a></p>`
      }
    ];
    if (!seqMap['CAC Engaged No-Claim']) {
      await sequenceEngine.createSequence({
        name: 'CAC Engaged No-Claim',
        description: 'Follow-up for CAC campaign clickers who viewed the financial argument but did not claim. Reinforces ROI framing.',
        triggerStatus: 'engaged',
        steps: cacEngagedSteps,
        active: true
      });
      console.log('[CRM] Seeded sequence: CAC Engaged No-Claim');
    } else if (seqMap['CAC Engaged No-Claim'].stepCount !== cacEngagedSteps.length) {
      await sequenceEngine.updateSequence(seqMap['CAC Engaged No-Claim'].id, { steps: cacEngagedSteps });
      console.log('[CRM] Updated sequence: CAC Engaged No-Claim (' + seqMap['CAC Engaged No-Claim'].stepCount + ' → ' + cacEngagedSteps.length + ' steps)');
    }

    const outreachSteps = [
          {
            delay_days: 0,
            subject_line: '{{first_name}}, your accountant profile is live on CanadaAccountants',
            body_template: `<p>Hi {{first_name}},</p>
<p>Your professional profile is now listed on <strong>CanadaAccountants</strong> — Canada's new platform connecting businesses with qualified accountants and CPAs.</p>
<p>We pulled your details from public CPA directory records. Here's what claiming your profile gets you:</p>
<ul>
<li><strong>Claimed badge</strong> — shows clients you're actively engaged</li>
<li><strong>Full profile control</strong> — add your photo, bio, specialties, and designations</li>
<li><strong>Client inquiries</strong> — receive contact requests directly through the platform</li>
</ul>
<p><a href="{{claim_url}}" style="display:inline-block;background:#2563eb;color:#fff;padding:12px 28px;border-radius:6px;text-decoration:none;font-weight:600;">Claim Your Profile</a></p>
<p style="color:#888;font-size:13px;">If you don't wish to claim, no action needed — your basic listing remains as-is.</p>
<p style="color:#999;font-size:11px;">CanadaAccountants.app | Toronto, ON, Canada<br><a href="{{unsubscribe_url}}">Unsubscribe</a></p>`
          },
          {
            delay_days: 5,
            subject_line: 'Businesses in {{city}} are searching — is your profile ready?',
            body_template: `<p>Hi {{first_name}},</p>
<p>We wanted to follow up — your profile on CanadaAccountants is live but unclaimed.</p>
<p>Claimed profiles include a registry-checked badge that prospective clients look for when choosing an accountant.</p>
<p>It takes less than 2 minutes:</p>
<p><a href="{{claim_url}}" style="display:inline-block;background:#2563eb;color:#fff;padding:12px 28px;border-radius:6px;text-decoration:none;font-weight:600;">Claim Your Profile</a></p>
<p style="color:#999;font-size:11px;">CanadaAccountants.app | Toronto, ON, Canada<br><a href="{{unsubscribe_url}}">Unsubscribe</a></p>`,
            send_condition: 'only_if_not_claimed'
          },
          {
            delay_days: 12,
            subject_line: '{{total_professionals}}+ CPAs are already listed on CanadaAccountants',
            body_template: `<p>Hi {{first_name}},</p>
<p>Over <strong>{{total_professionals}} accountants and CPAs</strong> across Canada are already listed on CanadaAccountants — and many have claimed their profiles to stand out to prospective clients.</p>
<p>Your {{city}} listing is still unclaimed. Claimed profiles display a claimed badge that businesses look for.</p>
<p><a href="{{claim_url}}" style="display:inline-block;background:#2563eb;color:#fff;padding:12px 28px;border-radius:6px;text-decoration:none;font-weight:600;">Claim Your Profile</a></p>
<p style="color:#888;font-size:13px;">No cost. Takes under 2 minutes.</p>
<p style="color:#999;font-size:11px;">CanadaAccountants.app | Toronto, ON, Canada<br><a href="{{unsubscribe_url}}">Unsubscribe</a></p>`,
            send_condition: 'only_if_not_claimed'
          },
          {
            delay_days: 19,
            subject_line: 'Your {{city}} listing is still unclaimed',
            body_template: `<p>Hi {{first_name}},</p>
<p>Businesses searching for accountants in {{city}} can see your profile on CanadaAccountants — but it's still unclaimed.</p>
<p>Unclaimed profiles show only basic directory data. When you claim yours, you control what clients see: your bio, specialties, designations, and a registry-checked badge.</p>
<p>It's free and takes under 2 minutes:</p>
<p><a href="{{claim_url}}" style="display:inline-block;background:#2563eb;color:#fff;padding:12px 28px;border-radius:6px;text-decoration:none;font-weight:600;">Claim Your Profile</a></p>
<p style="color:#999;font-size:11px;">CanadaAccountants.app | Toronto, ON, Canada<br><a href="{{unsubscribe_url}}">Unsubscribe</a></p>`,
            send_condition: 'only_if_not_claimed'
          },
          {
            delay_days: 28,
            subject_line: 'Last note about your CanadaAccountants profile',
            body_template: `<p>Hi {{first_name}},</p>
<p>This is our last email about your unclaimed profile on CanadaAccountants.</p>
<p>If you'd like to claim it, the link below will always work. If not, no worries — your basic listing stays as-is and we won't email you about this again.</p>
<p><a href="{{claim_url}}" style="display:inline-block;background:#2563eb;color:#fff;padding:12px 28px;border-radius:6px;text-decoration:none;font-weight:600;">Claim Your Profile</a></p>
<p>All the best,<br>The CanadaAccountants Team</p>
<p style="color:#999;font-size:11px;">CanadaAccountants.app | Toronto, ON, Canada<br><a href="{{unsubscribe_url}}">Unsubscribe</a></p>`,
            send_condition: 'only_if_not_claimed'
          }
    ];
    if (!seqMap['Initial Outreach']) {
      await sequenceEngine.createSequence({
        name: 'Initial Outreach',
        description: 'First-contact sequence for newly validated CPAs. Introduces the platform and invites them to claim their profile.',
        triggerStatus: 'validated',
        steps: outreachSteps,
        active: true
      });
      console.log('[CRM] Seeded sequence: Initial Outreach');
    } else if (seqMap['Initial Outreach'].stepCount < outreachSteps.length) {
      await sequenceEngine.updateSequence(seqMap['Initial Outreach'].id, { steps: outreachSteps });
      console.log('[CRM] Updated sequence: Initial Outreach (' + seqMap['Initial Outreach'].stepCount + ' → ' + outreachSteps.length + ' steps)');
    }

    const welcomeSteps = [
          {
            delay_days: 0,
            subject_line: 'Welcome to CanadaAccountants, {{first_name}}!',
            body_template: `<p>Hi {{first_name}},</p>
<p>Congratulations — your profile on <strong>CanadaAccountants</strong> is now live!</p>
<p>CPAs typically spend hundreds of hours a year on client development — networking, referrals, word of mouth. Your CanadaAccountants profile puts you in front of businesses that are already searching for a CPA in {{city}}. That's time back in your week.</p>
<p>Here are 3 things you can do right now to start attracting clients:</p>
<ol>
<li><strong>Complete your bio</strong> — it is what clients read before they get in touch</li>
<li><strong>Add your specialties</strong> — help the right clients find you</li>
<li><strong>Upload a professional photo</strong> — it helps clients recognise you</li>
</ol>
<p><a href="{{platform_url}}/cpa-dashboard" style="display:inline-block;background:#2563eb;color:#fff;padding:12px 28px;border-radius:6px;text-decoration:none;font-weight:600;">Go to Your Dashboard</a></p>
<p>Questions? Just reply to this email.</p>
<p style="color:#999;font-size:11px;">CanadaAccountants.app | Toronto, ON, Canada<br><a href="{{unsubscribe_url}}">Unsubscribe</a></p>`
          },
          {
            delay_days: 2,
            subject_line: '{{first_name}}, checking in on your profile',
            body_template: `<div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;color:#222;line-height:1.65;font-size:15px;">
<p>Hi {{first_name}},</p>
<p>Quick check-in. You claimed your CanadaAccountants profile a couple of days ago and I wanted to make sure everything looks right.</p>
<p>One question: what would make upgrading to the Professional tier worth it for you? Is it more client visibility? Match notifications? Something else entirely?</p>
<p>I ask because the platform is still early and the founding members' feedback directly shapes what we build next. Your answer matters more than you'd think.</p>
<p>If you're ready to upgrade now, it takes 30 seconds:</p>
<p style="margin:20px 0;text-align:center;">
  <a href="{{checkout_professional_url}}" style="display:inline-block;background:linear-gradient(135deg,#2563eb,#1e3a8a);color:#fff;text-decoration:none;padding:12px 28px;border-radius:6px;font-weight:600;">Upgrade to Professional — $299/mo</a>
</p>
<p>Either way, reply to this email. I read every one.</p>
<p style="margin-top:24px;">Arthur Kostaras<br>Founder, CanadaAccountants.app<br><a href="mailto:arthur@negotiateandwin.com">arthur@negotiateandwin.com</a></p>
</div>
<p style="color:#999;font-size:11px;">{{platform_name}} | <a href="{{unsubscribe_url}}">Unsubscribe</a></p>`
          },
          {
            delay_days: 3,
            subject_line: 'Maximize your visibility on CanadaAccountants',
            body_template: `<p>Hi {{first_name}},</p>
<p>Now that your profile is claimed, here's how top accountants on CanadaAccountants stand out:</p>
<ul>
<li><strong>Professional members</strong> appear at the top of search results in their city</li>
<li><strong>Featured profiles</strong> get a highlighted card that catches the eye</li>
<li><strong>Priority placement</strong> means more client inquiries, faster</li>
</ul>
<p>See what a Professional membership can do for your practice:</p>
<p><a href="{{platform_url}}/pricing" style="display:inline-block;background:#2563eb;color:#fff;padding:12px 28px;border-radius:6px;text-decoration:none;font-weight:600;">View Membership Options</a></p>
<p style="color:#999;font-size:11px;">CanadaAccountants.app | Toronto, ON, Canada<br><a href="{{unsubscribe_url}}">Unsubscribe</a></p>`
          },
          {
            delay_days: 10,
            subject_line: '{{first_name}}, here\'s exactly what your free profile does (and doesn\'t) get you',
            body_template: `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="max-width:600px;margin:0 auto;background:#ffffff;font-family:Arial,sans-serif;">
<tr><td style="background:linear-gradient(135deg,#2563eb 0%,#1e3a8a 100%);padding:28px 32px;color:#ffffff;">
<h1 style="margin:0;font-size:22px;font-weight:600;">CanadaAccountants</h1>
<p style="margin:6px 0 0;color:rgba(255,255,255,0.85);font-size:13px;">Your profile vs. paid tier</p>
</td></tr>
<tr><td style="padding:32px 32px 12px;color:#111;line-height:1.65;font-size:15px;">
<p>Hi {{first_name}},</p>
<p>It's been about ten days since you claimed your profile on CanadaAccountants. I want to be honest with you about what your free profile actually does — and what it doesn't.</p>
</td></tr>

<tr><td style="padding:0 32px 12px;">
<table cellpadding="0" cellspacing="0" border="0" width="100%" style="border-collapse:collapse;font-family:Arial,sans-serif;font-size:14px;">
<tr>
  <th style="text-align:left;padding:10px 12px;background:#f8fafc;border-bottom:2px solid #e2e8f0;">What you get</th>
  <th style="text-align:center;padding:10px 12px;background:#f8fafc;border-bottom:2px solid #e2e8f0;width:90px;">Free</th>
  <th style="text-align:center;padding:10px 12px;background:#eff6ff;border-bottom:2px solid #2563eb;width:90px;">Paid</th>
</tr>
<tr><td style="padding:10px 12px;border-bottom:1px solid #e2e8f0;">Profile visible in directory</td><td style="text-align:center;padding:10px 12px;border-bottom:1px solid #e2e8f0;color:#059669;">✓</td><td style="text-align:center;padding:10px 12px;border-bottom:1px solid #e2e8f0;color:#059669;background:#fafcff;">✓</td></tr>
<tr><td style="padding:10px 12px;border-bottom:1px solid #e2e8f0;">AI-generated bio</td><td style="text-align:center;padding:10px 12px;border-bottom:1px solid #e2e8f0;color:#059669;">✓</td><td style="text-align:center;padding:10px 12px;border-bottom:1px solid #e2e8f0;color:#059669;background:#fafcff;">✓</td></tr>
<tr><td style="padding:10px 12px;border-bottom:1px solid #e2e8f0;"><strong>Priority in search results</strong></td><td style="text-align:center;padding:10px 12px;border-bottom:1px solid #e2e8f0;color:#9ca3af;">—</td><td style="text-align:center;padding:10px 12px;border-bottom:1px solid #e2e8f0;color:#059669;background:#fafcff;">✓</td></tr>
<tr><td style="padding:10px 12px;border-bottom:1px solid #e2e8f0;"><strong>Direct client match notifications</strong></td><td style="text-align:center;padding:10px 12px;border-bottom:1px solid #e2e8f0;color:#9ca3af;">—</td><td style="text-align:center;padding:10px 12px;border-bottom:1px solid #e2e8f0;color:#059669;background:#fafcff;">✓</td></tr>
<tr><td style="padding:10px 12px;border-bottom:1px solid #e2e8f0;"><strong>Featured profile placement in {{city}}</strong></td><td style="text-align:center;padding:10px 12px;border-bottom:1px solid #e2e8f0;color:#9ca3af;">—</td><td style="text-align:center;padding:10px 12px;border-bottom:1px solid #e2e8f0;color:#059669;background:#fafcff;">✓</td></tr>
<tr><td style="padding:10px 12px;">Analytics &amp; profile views</td><td style="text-align:center;padding:10px 12px;color:#9ca3af;">—</td><td style="text-align:center;padding:10px 12px;color:#059669;background:#fafcff;">✓</td></tr>
</table>
</td></tr>

<tr><td style="padding:18px 32px 8px;color:#111;line-height:1.65;font-size:15px;">
<p>The honest version: <strong>your free profile shows up in the directory</strong>. That is meaningful — clients searching CanadaAccountants can find you. But you're not at the top of {{city}} results, you don't get notified when a client matches your specialty.</p>
<p>Here's the math: at $150/hour, five hours of networking costs $750. Your CanadaAccountants subscription starts at $199/month. Clients who find you through the platform skip the networking entirely — they're already searching for a CPA in {{city}}. One new client covers your subscription many times over.</p>
<p>If that math works for your practice, pick a tier:</p>
</td></tr>

<tr><td style="padding:8px 32px 8px;">
<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 auto;">
<tr><td style="background:#1e3a8a;border-radius:6px;padding:10px 28px;text-align:center;font-size:14px;"><a href="{{checkout_associate_url}}" style="color:#fff;text-decoration:none;font-weight:600;">Associate — $199/mo</a></td></tr>
<tr><td style="height:10px;"></td></tr>
<tr><td style="background:linear-gradient(135deg,#059669 0%,#047857 100%);border-radius:6px;padding:14px 36px;text-align:center;font-size:16px;"><a href="{{checkout_professional_url}}" style="color:#fff;text-decoration:none;font-weight:600;">Professional — $299/mo</a></td></tr>
<tr><td style="height:10px;"></td></tr>
<tr><td style="background:#1e3a8a;border-radius:6px;padding:10px 28px;text-align:center;font-size:14px;"><a href="{{checkout_enterprise_url}}" style="color:#fff;text-decoration:none;font-weight:600;">Enterprise — $599/mo</a></td></tr>
</table>
</td></tr>

<tr><td style="padding:18px 32px 24px;color:#111;line-height:1.65;font-size:15px;">
<p>If none of these are right for you yet, that's also useful information. Reply and tell me what's missing — I read every reply.</p>
<p>Arthur Kostaras<br>Founder, CanadaAccountants.app<br><a href="mailto:arthur@negotiateandwin.com">arthur@negotiateandwin.com</a></p>
</td></tr>
<tr><td style="background:#f5f5f5;padding:14px 32px;color:#888;font-size:11px;text-align:center;">
CanadaAccountants.app &middot; <a href="{{unsubscribe_url}}" style="color:#888;">Unsubscribe</a>
</td></tr>
</table>`
          },
          {
            delay_days: 14,
            subject_line: '{{first_name}}, do any of your clients own a business worth selling?',
            body_template: `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;margin:0 auto;font-family:Arial,sans-serif;">
<tr><td style="background:linear-gradient(135deg,#0F1629 0%,#1e3a8a 100%);padding:28px 32px;text-align:center;">
<h1 style="margin:0;color:#fff;font-size:20px;font-weight:700;">Canada Business Exits</h1>
<p style="margin:6px 0 0;color:rgba(255,255,255,0.7);font-size:12px;">AI-Matched Owner-Exit Advisory</p>
</td></tr>
<tr><td style="padding:28px 32px;color:#111;line-height:1.65;font-size:15px;">
<p>Hi {{first_name}},</p>
<p>As a CPA, you are often the first person a business owner talks to when they start thinking about selling. That conversation usually happens months — sometimes years — before any banker gets involved.</p>
<p>We built <strong>Canada Business Exits</strong> to make that next step easy for your clients. When a business owner is ready to explore a sale, we match them with a vetted M&amp;A banker whose sector expertise and deal-size track record fit their business. No upfront fees, no obligation, complete confidentiality.</p>
<p style="padding:14px 18px;background:#f5f5f5;border-left:3px solid #B8956A;margin:18px 0;"><strong>If you have a client who owns a business worth $2M+ and is thinking about their next chapter</strong> — retirement, partnership buyout, or a full sale — send them to <a href="https://canadabusinessexits.app" style="color:#1e3a8a;">canadabusinessexits.app</a>. We take it from there.</p>
<p>The intake is private and takes 60 seconds. Your client gets matched with a banker, and you stay in the loop as their trusted advisor.</p>
<p>Arthur Kostaras<br>Founder, Canada Business Exits<br><a href="mailto:arthur@canadabusinessexits.app">arthur@canadabusinessexits.app</a></p>
</td></tr>
<tr><td style="background:#f5f5f5;padding:14px 32px;color:#888;font-size:11px;text-align:center;">
<a href="https://canadabusinessexits.app" style="color:#888;">canadabusinessexits.app</a> &middot; <a href="{{unsubscribe_url}}" style="color:#888;">Unsubscribe</a>
</td></tr>
</table>`
          }
    ];
    if (!seqMap['Post-Claim Welcome']) {
      await sequenceEngine.createSequence({
        name: 'Post-Claim Welcome',
        description: 'Onboarding sequence for CPAs who just claimed their profile. Guides them to complete their listing and upgrade.',
        triggerStatus: 'claimed',
        steps: welcomeSteps,
        active: true
      });
      console.log('[CRM] Seeded sequence: Post-Claim Welcome');
    } else if (seqMap['Post-Claim Welcome'].stepCount < welcomeSteps.length) {
      await sequenceEngine.updateSequence(seqMap['Post-Claim Welcome'].id, { steps: welcomeSteps });
      console.log('[CRM] Updated sequence: Post-Claim Welcome (' + seqMap['Post-Claim Welcome'].stepCount + ' → ' + welcomeSteps.length + ' steps)');
    }
  } catch (err) {
    console.error('[CRM] Sequence seeding error:', err.message);
  }
})();

// AI Performance Scoring Engine API: retired 2026-10-05. It returned random
// "85-99%" scores and canned insights ("Excellent client retention rate") that
// no data supported. Anything shown to a client must come from real data; the
// 6-factor matcher below is the only scoring path.
app.post('/api/performance/score', (req, res) => {
  res.status(410).json({ error: 'Performance scoring has been retired. Use /api/match-cpas for data-based matches.' });
});

// =====================================================
// 6-FACTOR MATCHING ALGORITHM
// =====================================================

// House fallback CPA (Arthur, cpa_profiles.id=4; id 3 does not exist in production). Resolved by the fallback_priority flag first;
// if no active row carries the flag, use HOUSE_FALLBACK_CPA_ID so a mis-flagged row can't
// silently drop the house match (it did for every request until 2026-10-05).
async function findHouseFallbackCpa(tag) {
  const flagged = await pool.query("SELECT * FROM cpa_profiles WHERE COALESCE(fallback_priority, false) = true AND is_active = true LIMIT 1");
  if (flagged.rows.length) return flagged.rows[0];
  const id = parseInt(process.env.HOUSE_FALLBACK_CPA_ID || '4', 10);
  const byId = await pool.query('SELECT * FROM cpa_profiles WHERE id = $1', [id]);
  if (byId.rows.length) {
    const r = byId.rows[0];
    console.warn(`[${tag}] house fallback flag missing; using cpa_profiles.id=${id} (is_active=${r.is_active}, fallback_priority=${r.fallback_priority}). Set fallback_priority=true AND is_active=true on it.`);
    return r;
  }
  console.error(`[${tag}] house fallback unavailable: no flagged active cpa_profiles row and id=${id} not found`);
  return null;
}

async function runCPAMatchingAlgorithm(clientProfile) {
  try {
    const cpas = await pool.query(
      `SELECT cp.* FROM cpa_profiles cp
       WHERE cp.is_active = true AND cp.profile_status = 'active'
         AND cp.subscription_status = 'active'
         AND COALESCE(cp.fallback_priority, false) = false
       ORDER BY CASE cp.subscription_tier WHEN 'enterprise' THEN 1 WHEN 'professional' THEN 2 ELSE 3 END`
    );

    // Scorer extracted to a named function so the house fallback is scored identically (mirrors friction).
    function scoreCpaRow(cpa) {
      // Factor 1: Specialization Match (25%)
      let specScore = 50;
      const specs = typeof cpa.specializations === 'string' ? JSON.parse(cpa.specializations) : (cpa.specializations || []);
      if (clientProfile.service_type && specs.some(s => (s || '').toLowerCase().includes(clientProfile.service_type.toLowerCase()))) specScore = 95;
      else if (specs.length > 3) specScore = 70;

      // Factor 2: Client Size Fit (20%)
      let sizeScore = 50;
      const firmSize = (cpa.firm_size || '').toLowerCase();
      const clientSize = (clientProfile.business_size || '').toLowerCase();
      if (!clientSize) sizeScore = 70; // no preference
      else if (clientSize === 'large' && ['large', 'big 4', 'national'].some(s => firmSize.includes(s))) sizeScore = 95;
      else if (clientSize === 'large' && firmSize.includes('medium')) sizeScore = 70;
      else if (clientSize === 'medium' && ['medium', 'large', 'regional'].some(s => firmSize.includes(s))) sizeScore = 90;
      else if (clientSize === 'medium' && ['small', 'solo'].some(s => firmSize.includes(s))) sizeScore = 60;
      else if (clientSize === 'small' && ['small', 'solo', 'boutique'].some(s => firmSize.includes(s))) sizeScore = 90;
      else if (clientSize === 'small' && firmSize.includes('medium')) sizeScore = 75;
      else if (clientSize === 'solo' && ['solo', 'small', 'boutique'].some(s => firmSize.includes(s))) sizeScore = 95;
      else if (clientSize === 'solo') sizeScore = 60;
      else sizeScore = 65;

      // Factor 3: Fee Alignment (15%)
      let feeScore = 60;
      const feePreference = (clientProfile.fee_preference || '').toLowerCase();
      if (feePreference === 'no-preference' || !feePreference) feeScore = 80;
      else {
        const hourlyRate = parseFloat(cpa.hourly_rate_min) || 0;
        if (feePreference === 'budget') {
          feeScore = hourlyRate === 0 ? 75 : (hourlyRate < 150 ? 90 : (hourlyRate < 250 ? 60 : 30));
        } else if (feePreference === 'moderate') {
          feeScore = hourlyRate === 0 ? 70 : (hourlyRate >= 150 && hourlyRate <= 350 ? 90 : (hourlyRate < 150 ? 75 : 50));
        } else if (feePreference === 'premium') {
          feeScore = hourlyRate >= 300 ? 90 : (hourlyRate >= 200 ? 70 : 50);
        } else {
          feeScore = 60;
        }
      }

      // Factor 4: Regulatory Verification (pass/fail gate)
      // registry_checked scores 70: paid profiles were stamped 'verified' (100) by the
      // payment webhook before ruling B8; the weight is 0.00 so only the <50 gate below
      // matters, and 70 keeps the gate open exactly as 100 did. Eligibility unchanged.
      let regScore = cpa.verification_status === 'verified' ? 100
        : cpa.verification_status === 'registry_checked' ? 70
        : (cpa.designation ? 70 : 30);

      // Factor 5: Geographic Proximity (20%)
      let geoScore = 50;
      if (clientProfile.province && cpa.province && clientProfile.province.toLowerCase() === cpa.province.toLowerCase()) geoScore = 95;
      else if (['ON','QC'].includes((clientProfile.province || '').toUpperCase()) && ['ON','QC'].includes((cpa.province || '').toUpperCase())) geoScore = 70;
      else geoScore = 40;
      if ((clientProfile.meeting_preference || '').toLowerCase() === 'virtual') geoScore = Math.max(geoScore, 80);

      // Factor 6: Availability & Capacity (20%)
      let availScore = 70;
      if (cpa.subscription_tier === 'enterprise') availScore = 95;
      else if (cpa.subscription_tier === 'professional') availScore = 80;
      else availScore = 60;

      const overall = (specScore * 0.25) + (sizeScore * 0.20) + (feeScore * 0.15) + (regScore * 0.00) + (geoScore * 0.20) + (availScore * 0.20);
      // Regulatory is a gate: if < 50, cap overall at 40
      const finalScore = regScore < 50 ? Math.min(overall, 40) : overall;

      return {
        cpa, overall_score: Math.round(finalScore * 100) / 100,
        specialization_score: specScore, client_size_score: sizeScore,
        fee_score: feeScore, regulatory_score: regScore,
        geographic_score: geoScore, availability_score: availScore
      };
    }
    // Only CPAs who can take the work are matches (services/cpa-match-eligibility.js);
    // the score then ranks them.
    const client = { province: clientProfile.province, location: clientProfile.city, meetingPreference: clientProfile.meeting_preference };
    const scored = cpas.rows.filter(cpa => cpaEligibility(client, cpa).ok).map(scoreCpaRow);

    scored.sort((a, b) => b.overall_score - a.overall_score);
    const topMatches = scored.slice(0, 5);

    // SEV3-B: house fallback — append the canonical Arthur CPA ONLY when real matches < 3 (mirrors
    // the friction pipeline at server.js ~2565). Appended after ranking + before the store loop so it
    // persists to `matches`, and scored identically via scoreCpaRow so it never competes for a slot.
    if (topMatches.length < 3) {
      const fb = await findHouseFallbackCpa('CPAMatch');
      if (fb && !topMatches.some(m => m.cpa.id === fb.id)) {
        topMatches.push(scoreCpaRow(fb));
        console.log(`[CPAMatch] house fallback appended (real matches=${topMatches.length - 1})`);
      }
    }

    // Store matches in DB
    for (const match of topMatches) {
      await pool.query(
        `INSERT INTO matches (cpa_profile_id, client_profile_id, overall_score, specialization_score, client_size_score, fee_score, regulatory_score, geographic_score, availability_score, algorithm_version, status, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'v1.0','pending', NOW() + INTERVAL '7 days')`,
        [match.cpa.id, clientProfile.id, match.overall_score, match.specialization_score, match.client_size_score, match.fee_score, match.regulatory_score, match.geographic_score, match.availability_score]
      );
    }

    return topMatches;
  } catch (error) {
    console.error('CPA matching algorithm error:', error);
    return [];
  }
}

// CPA Matching Algorithm - 6-factor weighted scoring
app.post('/api/match-cpas', async (req, res) => {
  try {
    const { province, city, specialization, email, name, phone, businessRequirements,
            businessSize, budgetRange, feePreference, meetingPreference, serviceType, timeline } = req.body;
    const searchProvince = province || businessRequirements?.province || '';
    const searchCity = city || businessRequirements?.city || '';
    const searchSpec = specialization || serviceType || businessRequirements?.specialization || businessRequirements?.industry || '';
    const searchBusinessSize = businessSize || businessRequirements?.businessSize || '';
    const searchFeePreference = feePreference || businessRequirements?.feePreference || '';
    const searchMeetingPreference = meetingPreference || businessRequirements?.meetingPreference || '';
    const searchBudgetRange = budgetRange || businessRequirements?.budgetRange || '';
    const searchTimeline = timeline || businessRequirements?.timeline || '';

    // Create client profile
    const clientResult = await pool.query(
      `INSERT INTO client_profiles (service_type, business_size, budget_range, fee_preference, province, city, meeting_preference, contact_name, contact_email, contact_phone, timeline)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [searchSpec, searchBusinessSize, searchBudgetRange, searchFeePreference, searchProvince, searchCity, searchMeetingPreference, name || '', email || '', phone || '', searchTimeline]
    );

    // Store in legacy table too (backwards compat)
    try {
      await pool.query(
        `INSERT INTO client_search_requests (email, name, phone, province, city, specialization, matched_count)
         VALUES ($1, $2, $3, $4, $5, $6, 0)`,
        [email || '', name || '', phone || '', searchProvince, searchCity, searchSpec]
      );
    } catch (searchErr) {
      console.error('[Match] Search request storage error (non-fatal):', searchErr.message);
    }

    // Log search event (non-blocking)
    pool.query(
      `INSERT INTO search_events (platform, city, province, specialty, session_id) VALUES ($1, $2, $3, $4, $5)`,
      ['accountants', searchCity || null, searchProvince || null, searchSpec || null, req.headers['x-session-id'] || null]
    ).catch(() => {}); // non-critical, fire-and-forget

    // Run 6-factor matching algorithm
    const matches = await runCPAMatchingAlgorithm(clientResult.rows[0]);

    // Update matched count on client profile
    pool.query(`UPDATE client_profiles SET total_matches = $1 WHERE id = $2`, [matches.length, clientResult.rows[0].id]).catch(() => {}); // non-critical, fire-and-forget

    // Format response (preserve existing response shape for frontend compat)
    const scoredMatches = matches.map(m => ({
      id: m.cpa.id,
      name: `${m.cpa.first_name} ${m.cpa.last_name}`.trim(),
      specialties: Array.isArray(m.cpa.specializations) ? m.cpa.specializations : (typeof m.cpa.specializations === 'string' ? JSON.parse(m.cpa.specializations) : []),
      experience: m.cpa.years_experience,
      location: [m.cpa.city, m.cpa.province].filter(Boolean).join(', '),
      firmName: m.cpa.firm_name,
      matchScore: Math.min(Math.round(m.overall_score), 100),
      factorScores: {
        specialization: m.specialization_score,
        clientSize: m.client_size_score,
        fee: m.fee_score,
        regulatory: m.regulatory_score,
        geographic: m.geographic_score,
        availability: m.availability_score
      },
      recommendationReason: `${m.cpa.years_experience || 0}+ years experience` +
        (m.cpa.firm_name ? ` at ${m.cpa.firm_name}` : '') +
        (m.cpa.city ? ` in ${m.cpa.city}` : '')
    }));

    res.json({
      success: true,
      matches: scoredMatches,
      totalMatches: scoredMatches.length,
      searchCriteria: { province: searchProvince, city: searchCity, specialization: searchSpec },
      algorithmVersion: 'v1.0'
    });

    // ── Admin notification: ALWAYS fire on every submission ──
    // CLAUDE.md rule: every "received/submitted" form must notify admin within 60s.
    // No gating on match count or contact fields — admin sees everything.
    try {
      const adminResult = await sendEmail({
        to: process.env.ADMIN_EMAIL || 'arthur@negotiateandwin.com',
        from: 'Arthur Kostaras <arthur@canadaaccountants.app>',
        replyTo: 'arthur@negotiateandwin.com',
        subject: `NEW SME MATCH REQUEST: ${name || email || 'Anonymous'} looking for ${searchSpec || 'CPA'} in ${searchProvince || 'Canada'}`,
        html: `
          <h2 style="color:#2563eb;">New SME Match Request</h2>
          <p>An SME just submitted a find-a-CPA request on CanadaAccountants.</p>
          <table style="width:100%;border-collapse:collapse;margin:16px 0;">
            <tr><td style="padding:8px;border:1px solid #e2e8f0;font-weight:bold;background:#eff6ff;">Name</td><td style="padding:8px;border:1px solid #e2e8f0;">${name || '—'}</td></tr>
            <tr><td style="padding:8px;border:1px solid #e2e8f0;font-weight:bold;background:#eff6ff;">Email</td><td style="padding:8px;border:1px solid #e2e8f0;"><a href="mailto:${email}">${email || '—'}</a></td></tr>
            <tr><td style="padding:8px;border:1px solid #e2e8f0;font-weight:bold;background:#eff6ff;">Phone</td><td style="padding:8px;border:1px solid #e2e8f0;">${phone || '—'}</td></tr>
            <tr><td style="padding:8px;border:1px solid #e2e8f0;font-weight:bold;background:#eff6ff;">Service Type</td><td style="padding:8px;border:1px solid #e2e8f0;">${searchSpec || '—'}</td></tr>
            <tr><td style="padding:8px;border:1px solid #e2e8f0;font-weight:bold;background:#eff6ff;">Business Size</td><td style="padding:8px;border:1px solid #e2e8f0;">${searchBusinessSize || '—'}</td></tr>
            <tr><td style="padding:8px;border:1px solid #e2e8f0;font-weight:bold;background:#eff6ff;">Timeline</td><td style="padding:8px;border:1px solid #e2e8f0;">${searchTimeline || '—'}</td></tr>
            <tr><td style="padding:8px;border:1px solid #e2e8f0;font-weight:bold;background:#eff6ff;">Province</td><td style="padding:8px;border:1px solid #e2e8f0;">${searchProvince || '—'}</td></tr>
            <tr><td style="padding:8px;border:1px solid #e2e8f0;font-weight:bold;background:#eff6ff;">Budget</td><td style="padding:8px;border:1px solid #e2e8f0;">${searchBudgetRange || '—'}</td></tr>
            <tr><td style="padding:8px;border:1px solid #e2e8f0;font-weight:bold;background:#eff6ff;">Fee Preference</td><td style="padding:8px;border:1px solid #e2e8f0;">${searchFeePreference || '—'}</td></tr>
            <tr><td style="padding:8px;border:1px solid #e2e8f0;font-weight:bold;background:#eff6ff;">Source</td><td style="padding:8px;border:1px solid #e2e8f0;">${req.body.source || 'unknown'}</td></tr>
            <tr><td style="padding:8px;border:1px solid #e2e8f0;font-weight:bold;background:#eff6ff;">client_profile_id</td><td style="padding:8px;border:1px solid #e2e8f0;">${clientResult.rows[0].id}</td></tr>
          </table>
          <p><strong>Matches generated:</strong> ${scoredMatches.length}</p>
          ${scoredMatches.slice(0,3).map(m => `<p style="margin:4px 0;color:#666;font-size:13px;">→ ${m.name} (${m.firmName || 'no firm'}) — score ${m.matchScore}</p>`).join('')}
          <p style="color:#888;font-size:12px;">${new Date().toISOString()}</p>
        `,
      });
      if (adminResult && adminResult.success) {
        console.log(`[Match] Admin notification sent to ${process.env.ADMIN_EMAIL || 'arthur@negotiateandwin.com'} (id: ${adminResult.id})`);
      } else {
        console.error('[Match] Admin notification FAILED:', JSON.stringify(adminResult));
      }
    } catch (notifyErr) {
      console.error('[Match] Admin notification exception:', notifyErr.message, notifyErr.stack);
    }

    // Notify matched CPAs about new client interest (only if there's contact info to share).
    // SENDING gated behind FRICTION_NOTIFY_ENABLED (default OFF) — this leg was previously live+un-gated.
    const MC_NOTIFY_ENABLED = process.env.FRICTION_NOTIFY_ENABLED === 'true';
    if (scoredMatches.length > 0 && (email || name)) {
      for (const match of scoredMatches) {
        const cpaEmail = await pool.query('SELECT email FROM cpa_profiles WHERE id = $1', [match.id]);
        if (cpaEmail.rows[0]?.email) {
          if (!MC_NOTIFY_ENABLED) {
            console.log(`[Match-search][DRY-RUN] would notify CPA ${cpaEmail.rows[0].email} (FRICTION_NOTIFY_ENABLED off)`);
            continue;
          }
          sendEmail({
            to: cpaEmail.rows[0].email,
            subject: `New Client Match: ${searchCity || searchProvince || 'A client'} is looking for a ${searchSpec || 'CPA'}`,
            html: `
              <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;">
                <div style="background:linear-gradient(135deg,#2563eb,#1e3a8a);padding:24px 32px;border-radius:8px 8px 0 0;">
                  <h2 style="margin:0;color:#fff;font-size:20px;">New Client Match</h2>
                  <p style="margin:4px 0 0;color:rgba(255,255,255,0.8);font-size:13px;">CanadaAccountants.app</p>
                </div>
                <div style="padding:28px 32px;background:#fff;border:1px solid #e2e8f0;border-top:none;border-radius:0 0 8px 8px;">
                  <p style="color:#333;font-size:15px;">A potential client in <strong>${searchCity || searchProvince || 'Canada'}</strong> is looking for help with <strong>${searchSpec || 'accounting services'}</strong>.</p>
                  <p style="color:#333;font-size:14px;">Your profile matched based on your experience and location. Log in to your dashboard to view details and respond.</p>
                  <div style="text-align:center;margin:24px 0;">
                    <a href="${FRONTEND_URL}/cpa-dashboard" style="display:inline-block;padding:12px 28px;background:linear-gradient(135deg,#2563eb,#1e3a8a);color:#fff;text-decoration:none;border-radius:6px;font-weight:600;">View Match Details</a>
                  </div>
                </div>
              </div>
            `,
          }).catch(() => {});
        }
      }
    }
  } catch (error) {
    console.error('CPA matching error:', error);
    res.status(500).json({ error: 'CPA matching failed' });
  }
});

// =====================================================
// FRICTION ELIMINATION API ENDPOINTS
// =====================================================

// SME Friction Elimination Matching Request
app.post('/api/friction/sme-match-request', async (req, res) => {
  try {
    const frictionRequest = req.body;
    
    console.log('🔥 Processing SME friction elimination request:', frictionRequest);

    // Generate unique request ID
    const requestId = `req_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    
    // Store friction request in database
    const insertQuery = `
      INSERT INTO sme_friction_requests (
        request_id, pain_point, business_type, business_size, services_needed,
        time_being_lost, urgency_level, budget_range, contact_info, additional_context,
        friction_score, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW())
      RETURNING *;
    `;

    // Calculate friction score based on pain points
    const frictionScore = calculateFrictionScore(frictionRequest);
    
    const result = await pool.query(insertQuery, [
      requestId,
      frictionRequest.painPoint || 'general',
      frictionRequest.businessType || 'small_business',
      frictionRequest.businessSize || 'small',
      JSON.stringify(frictionRequest.servicesNeeded || []),
      frictionRequest.timeBeingLost || 'moderate',
      frictionRequest.urgencyLevel || 'urgent',
      frictionRequest.budgetRange || 'standard',
      JSON.stringify(frictionRequest.contactInfo || {}),
      frictionRequest.additionalContext || '',
      frictionScore
    ]);

    // Log search event (non-blocking)
    const ci = frictionRequest.contactInfo || {};
    pool.query(
      `INSERT INTO search_events (platform, city, province, specialty, session_id) VALUES ($1, $2, $3, $4, $5)`,
      ['accountants', ci.city || null, ci.province || null, frictionRequest.painPoint || (frictionRequest.servicesNeeded || [])[0] || null, req.headers['x-session-id'] || null]
    ).catch(() => {}); // non-critical, fire-and-forget

    // Generate CPA matches based on friction points
    const cpaMatches = await generateFrictionBasedMatches(frictionRequest, frictionScore);
    
    // Store matches for later retrieval
    await storeFrictionMatches(requestId, cpaMatches);

    // Send immediate response
    res.json({
      success: true,
      requestId: requestId,
      message: 'Friction elimination request processed successfully',
      frictionScore: frictionScore,
      estimatedMatches: cpaMatches.length,
      nextSteps: {
        matchingTimeframe: '1 business day',
        followUpMethod: 'email',
        expectedResults: `${cpaMatches.length} highly compatible CPAs identified`
      },
      redirectUrl: `/match-results/${requestId}`,
      timestamp: new Date().toISOString()
    });

    // Send notification email (async)
    setTimeout(() => {
      sendFrictionMatchNotification(requestId, frictionRequest, cpaMatches);
    }, 1000);

    // Notify matched CPAs about the client inquiry.
    // SENDING gated behind FRICTION_NOTIFY_ENABLED (default OFF). The lookup below is currently
    // id-broken (scraped_cpas.id vs cpa_id) and never resolves; the gate lands FIRST (this commit),
    // the id fix is a separate commit, so fixing the lookup can never silently start live sends.
    const NOTIFY_ENABLED = process.env.FRICTION_NOTIFY_ENABLED === 'true';
    for (const match of cpaMatches) {
      try {
        const cpaRow = await pool.query(
          `SELECT email, first_name, id AS profile_id FROM cpa_profiles WHERE id::text = $1`, [String(match.id)]);
        const cpaEmail = cpaRow.rows[0]?.email;
        if (cpaEmail) {
          const ci = frictionRequest.contactInfo || {};
          if (!NOTIFY_ENABLED) {
            console.log(`[Match][DRY-RUN] would notify CPA ${cpaEmail} re request ${requestId} (FRICTION_NOTIFY_ENABLED off)`);
            continue;
          }
          try {
            await sendEmail({
              to: cpaEmail,
              subject: `New Client Match: ${ci.location || ci.province || 'A client'} needs ${frictionRequest.painPoint || 'accounting help'}`,
              html: `<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;">
                <div style="background:linear-gradient(135deg,#2563eb,#1e3a8a);padding:24px 32px;border-radius:8px 8px 0 0;">
                  <h2 style="margin:0;color:#fff;font-size:20px;">New Client Match</h2>
                  <p style="margin:4px 0 0;color:rgba(255,255,255,0.8);font-size:13px;">CanadaAccountants.app</p>
                </div>
                <div style="padding:28px 32px;background:#fff;border:1px solid #e2e8f0;border-top:none;border-radius:0 0 8px 8px;">
                  <p style="color:#333;font-size:15px;">A potential client is looking for help with <strong>${frictionRequest.painPoint || 'accounting services'}</strong>.</p>
                  <p style="color:#333;font-size:14px;">Your profile matched at <strong>${match.matchScore}%</strong>.</p>
                  <div style="text-align:center;margin:24px 0;">
                    <a href="https://canadaaccountants.app/cpa-dashboard" style="display:inline-block;padding:12px 28px;background:linear-gradient(135deg,#2563eb,#1e3a8a);color:#fff;text-decoration:none;border-radius:6px;font-weight:600;">View Match Details</a>
                  </div>
                </div>
              </div>`,
            });
            await pool.query('UPDATE friction_matches SET professional_notified_at = NOW() WHERE request_id = $1 AND cpa_id = $2', [requestId, String(match.id)]);
            console.log(`[Match] Notified CPA ${cpaEmail} about client match (${match.matchScore}%)`);
          } catch (sendErr) {
            console.error(`[Match] CPA notification error for ${cpaEmail}:`, sendErr.message);
          }
        }
      } catch (notifyErr) {
        console.error('[Match] CPA notification lookup error:', notifyErr.message);
      }
    }

    // Track outreach conversion (async, non-blocking)
    const smeEmail = frictionRequest.contactInfo?.email;
    if (smeEmail) {
      outreachEngine.trackConversion(smeEmail, null).catch(err => {
        console.error('Outreach conversion tracking error (non-fatal):', err.message);
      });
    }

  } catch (error) {
    console.error('❌ SME friction request error:', error);
    res.status(500).json({ 
      error: 'Failed to process friction elimination request',
      details: error.message 
    });
  }
});

// CPA Friction Elimination Registration
app.post('/api/friction/cpa-registration', async (req, res) => {
  try {
    const cpaRequest = req.body;
    
    console.log('🔥 Processing CPA friction elimination registration:', cpaRequest);

    // Generate unique CPA registration ID
    const registrationId = `cpa_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    
    // Calculate CPA friction elimination score
    const cpaFrictionScore = calculateCPAFrictionScore(cpaRequest);
    
    // Store CPA registration
    const insertQuery = `
      INSERT INTO cpa_friction_profiles (
        registration_id, marketing_waste_amount, sales_cycle_length, current_win_rate,
        lead_generation_method, biggest_challenge, target_client_size, designation,
        contact_info, availability, friction_elimination_score, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW())
      RETURNING *;
    `;

    const result = await pool.query(insertQuery, [
      registrationId,
      cpaRequest.marketingWasteAmount || '30000',
      cpaRequest.salesCycleLength || '585',
      cpaRequest.currentWinRate || '25',
      cpaRequest.leadGenerationMethod || 'traditional',
      cpaRequest.biggestChallenge || 'lead_qualification',
      cpaRequest.targetClientSize || 'small_medium',
      JSON.stringify(cpaRequest.specializations || []),
      JSON.stringify(cpaRequest.contactInfo || {}),
      cpaRequest.availability || 'immediately',
      cpaFrictionScore
    ]);

    // Generate potential client matches
    const potentialClients = await generateCPAClientMatches(cpaRequest, cpaFrictionScore);
    
    res.json({
      success: true,
      registrationId: registrationId,
      message: 'CPA friction elimination registration successful',
      frictionEliminationScore: cpaFrictionScore,
      marketingWasteSavings: `$${parseInt(cpaRequest.marketingWasteAmount || 30000).toLocaleString()}`,
      salesCycleImprovement: '585 days → 24 hours',
      winRateProjection: '25% → 70%+',
      potentialMatches: potentialClients.length,
      nextSteps: {
        onboardingCall: 'Within 1 business day',
        firstClient: 'Within 72 hours',
        fullIntegration: 'Within 1 week'
      },
      timestamp: new Date().toISOString()
    });

    // Send CPA onboarding email (async)
    setTimeout(() => {
      sendCPAOnboardingEmail(registrationId, cpaRequest, potentialClients);
    }, 1000);

  } catch (error) {
    console.error('❌ CPA friction registration error:', error);
    res.status(500).json({ 
      error: 'Failed to process CPA friction elimination registration',
      details: error.message 
    });
  }
});

// Get Friction Match Results
app.get('/api/friction/match-results/:requestId', async (req, res) => {
  try {
    const { requestId } = req.params;
    
    console.log(`🔍 Retrieving friction match results for: ${requestId}`);

    // Get request details
    const requestQuery = `
      SELECT * FROM sme_friction_requests 
      WHERE request_id = $1;
    `;
    
    const requestResult = await pool.query(requestQuery, [requestId]);
    
    if (requestResult.rows.length === 0) {
      return res.status(404).json({ error: 'Match request not found' });
    }

    const frictionRequest = requestResult.rows[0];
    
    // Get CPA matches
    const matchesQuery = `
      SELECT * FROM friction_matches 
      WHERE request_id = $1 
      ORDER BY match_score DESC;
    `;
    
    const matchesResult = await pool.query(matchesQuery, [requestId]);
    const cpaMatches = matchesResult.rows;

    // Enhance matches with real-time data
    const enhancedMatches = await enhanceMatchesWithRealtimeData(cpaMatches);
    
    res.json({
      success: true,
      requestDetails: {
        requestId: frictionRequest.request_id,
        painPoint: frictionRequest.pain_point,
        businessType: frictionRequest.business_type,
        urgencyLevel: frictionRequest.urgency_level,
        frictionScore: frictionRequest.friction_score,
        submittedAt: frictionRequest.created_at
      },
      matches: enhancedMatches,
      totalMatches: enhancedMatches.length,
      frictionEliminationSummary: {
        avgTimeReduction: '20+ hours/month recovered',
        avgCostSavings: '$3,534/year in tax optimization',
        successProbability: '85%+',
        implementationTime: '24-48 hours'
      },
      nextSteps: generateNextSteps(enhancedMatches),
      timestamp: new Date().toISOString()
    });

  } catch (error) {
    console.error('❌ Error retrieving friction match results:', error);
    res.status(500).json({ 
      error: 'Failed to retrieve match results',
      details: error.message 
    });
  }
});

// Friction Analytics Dashboard
app.get('/api/friction/analytics', async (req, res) => {
  try {
    console.log('📊 Generating friction elimination analytics');

    // Get friction elimination metrics
    const metricsQuery = `
      WITH friction_metrics AS (
        SELECT 
          COUNT(*) as total_requests,
          AVG(friction_score) as avg_friction_score,
          COUNT(CASE WHEN urgency_level = 'emergency' THEN 1 END) as emergency_requests,
          COUNT(CASE WHEN pain_point = 'time-drain' THEN 1 END) as time_drain_requests,
          COUNT(CASE WHEN pain_point = 'tax-stress' THEN 1 END) as tax_stress_requests,
          COUNT(CASE WHEN pain_point = 'cpa-search' THEN 1 END) as cpa_search_requests,
          COUNT(CASE WHEN pain_point = 'financial-chaos' THEN 1 END) as financial_chaos_requests
        FROM sme_friction_requests
        WHERE created_at::timestamp >= NOW() - INTERVAL '30 days'
      ),
      cpa_metrics AS (
        SELECT 
          COUNT(*) as total_cpa_registrations,
          AVG(CAST(marketing_waste_amount AS NUMERIC)) as avg_marketing_waste,
          AVG(CAST(sales_cycle_length AS NUMERIC)) as avg_sales_cycle,
          AVG(CAST(current_win_rate AS NUMERIC)) as avg_win_rate
        FROM cpa_friction_profiles
        WHERE created_at::timestamp >= NOW() - INTERVAL '30 days'
      )
      SELECT fm.*, cm.* FROM friction_metrics fm, cpa_metrics cm;
    `;

    const result = await pool.query(metricsQuery);
    const metrics = result.rows[0];

    const analytics = {
      frictionEliminationMetrics: {
        totalRequests: parseInt(metrics.total_requests) || 0,
        avgFrictionScore: parseFloat(metrics.avg_friction_score) || 0,
        painPointDistribution: {
          timeDrain: parseInt(metrics.time_drain_requests) || 0,
          taxStress: parseInt(metrics.tax_stress_requests) || 0,
          cpaSearch: parseInt(metrics.cpa_search_requests) || 0,
          financialChaos: parseInt(metrics.financial_chaos_requests) || 0
        },
        urgencyLevels: {
          emergency: parseInt(metrics.emergency_requests) || 0
        }
      },
      cpaFrictionMetrics: {
        totalRegistrations: parseInt(metrics.total_cpa_registrations) || 0,
        avgMarketingWaste: parseFloat(metrics.avg_marketing_waste) || 30000,
        avgSalesCycle: parseFloat(metrics.avg_sales_cycle) || 585,
        avgWinRate: parseFloat(metrics.avg_win_rate) || 25
      },
      frictionEliminationImpact: {
        totalTimeSaved: calculateTotalTimeSaved(metrics),
        totalCostSavings: calculateTotalCostSavings(metrics),
        salesCycleReduction: '585 days → 24 hours (96% improvement)',
        winRateImprovement: '25% → 70%+ (180% improvement)',
        marketingWasteElimination: '$30,000+ → $1,000 (97% reduction)'
      },
      timestamp: new Date().toISOString()
    };

    res.json(analytics);

  } catch (error) {
    console.error('❌ Error generating friction analytics:', error);
    res.status(500).json({ 
      error: 'Failed to generate friction analytics',
      details: error.message 
    });
  }
});

// =====================================================================
// LIVE MARKET INTELLIGENCE APIs
// =====================================================================

// Live Industry Data Endpoint
app.get('/api/market/industry-data', async (req, res) => {
  try {
    console.log('🔥 Generating live market intelligence data');
    
    const marketData = {
      industries: [
        {
          name: 'Technology & Software',
          marketShare: 27.1,
          growthTrend: '+15%',
          primaryChallenge: 'Rapid scaling & investor reporting',
          cpaSpecialization: 'Growth-stage expertise'
        },
        {
          name: 'Retail & E-commerce',
          marketShare: 17.0,
          growthTrend: '→ 0%',
          primaryChallenge: 'Multi-channel integration',
          cpaSpecialization: 'E-commerce accounting'
        },
        {
          name: 'Manufacturing',
          marketShare: 15.4,
          growthTrend: '↘ -5%',
          primaryChallenge: 'Cost accounting precision',
          cpaSpecialization: 'Industrial accounting'
        },
        {
          name: 'Healthcare & Medical',
          marketShare: 12.6,
          growthTrend: '↗ +8%',
          primaryChallenge: 'Regulatory compliance',
          cpaSpecialization: 'Healthcare regulations'
        },
        {
          name: 'Construction & Real Estate',
          marketShare: 10.1,
          growthTrend: '↗ +12%',
          primaryChallenge: 'Project-based accounting',
          cpaSpecialization: 'Construction accounting'
        }
      ],
      lastUpdated: new Date().toISOString(),
      updateFrequency: '24 hours'
    };
    
    res.json(marketData);
  } catch (error) {
    console.error('❌ Error generating market data:', error);
    res.status(500).json({
      error: 'Failed to generate market intelligence',
      details: error.message
    });
  }
});

// Live SME Insights Endpoint
app.get('/api/market/sme-insights', async (req, res) => {
  try {
    console.log('📊 Generating live SME market insights');
    
    const smeInsights = {
      keyMetrics: [
        {
          metric: '60%',
          description: 'of Canadian SMEs face cash flow management challenges',
          source: 'CW Bank Survey, 2025',
          updated: '09:49 AM ET'
        },
        {
          metric: '47%',
          description: 'QuickBooks market dominance among Canadian SMEs',
          source: 'Statistics Canada Advanced Technology Survey 2022',
          updated: '09:49 AM ET'
        },
        {
          metric: '34%',
          description: 'SMEs in active scaling phase, requiring specialized growth-stage CPA expertise',
          source: 'Intuit QuickBooks 2025 Survey',
          updated: '09:49 AM ET'
        }
      ],
      timestamp: new Date().toISOString(),
      updateFrequency: 'Real-Time'
    };
    
    res.json(smeInsights);
  } catch (error) {
    console.error('❌ Error generating SME insights:', error);
    res.status(500).json({
      error: 'Failed to generate SME insights',
      details: error.message
    });
  }
});

// =====================================================
// FRICTION ELIMINATION HELPER FUNCTIONS
// =====================================================

function calculateFrictionScore(request) {
  let score = 0;
  
  // Pain point scoring
  const painPointScores = {
    'time-drain': 25,
    'tax-stress': 20,
    'cpa-search': 30,
    'financial-chaos': 35
  };
  score += painPointScores[request.painPoint] || 20;
  
  // Urgency scoring
  const urgencyScores = {
    'emergency': 30,
    'urgent': 20,
    'soon': 10,
    'flexible': 5
  };
  score += urgencyScores[request.urgencyLevel] || 15;
  
  // Business size impact
  const sizeScores = {
    'startup': 10,
    'small': 15,
    'medium': 20,
    'large': 25
  };
  score += sizeScores[request.businessSize] || 15;
  
  // Time being lost
  const timeScores = {
    'minimal': 5,
    'moderate': 15,
    'significant': 25,
    'severe': 35
  };
  score += timeScores[request.timeBeingLost] || 15;
  
  return Math.min(100, score);
}

function calculateCPAFrictionScore(request) {
  let score = 0;
  
  // Marketing waste impact
  const wasteAmount = parseInt(request.marketingWasteAmount) || 30000;
  score += Math.min(40, wasteAmount / 1000);
  
  // Sales cycle length impact
  const cycleLength = parseInt(request.salesCycleLength) || 585;
  score += Math.min(30, cycleLength / 20);
  
  // Win rate impact (inverse scoring)
  const winRate = parseInt(request.currentWinRate) || 25;
  score += Math.max(0, 30 - winRate);
  
  return Math.min(100, score);
}

async function generateFrictionBasedMatches(request, frictionScore) {
  try {
    // Query real CPAs. Exclude Arthur-linked, @testcpa seed, and the fallback profile
    // from the SCORED pool entirely; the house fallback enters only via the <3 append below.
    const result = await pool.query(
      `SELECT * FROM cpa_profiles WHERE is_active = true
         AND COALESCE(fallback_priority, false) = false
         AND email NOT ILIKE '%@testcpa.com'
         AND email NOT ILIKE 'arthur@%' AND email NOT ILIKE 'arthur+%' AND email NOT ILIKE '%negotiateandwin%'
         AND email NOT ILIKE '%akrosfinancial%'
         AND email NOT ILIKE '%@test.%' AND email NOT ILIKE '%@example.%'`
    );

    if (result.rows.length === 0) {
      return [];
    }

    // Map pain points to relevant specializations
    const painPointSpecializations = {
      'time-drain': ['bookkeeping', 'payroll', 'small business', 'accounting'],
      'tax-stress': ['tax-planning', 'tax', 'compliance', 'tax planning'],
      'financial-chaos': ['cfo-services', 'financial-planning', 'financial', 'consulting', 'advisory'],
      'cpa-search': null // matches all specializations
    };

    const relevantSpecs = painPointSpecializations[request.painPoint] || null;

    // Score each CPA (reusable so the house fallback is scored identically).
    const scoreCPA = (cpa) => {
      let score = 0;

      // Specialization match (0-40 pts)
      if (relevantSpecs) {
        const cpaSpecs = Array.isArray(cpa.specializations)
          ? cpa.specializations
          : (typeof cpa.specializations === 'string' ? JSON.parse(cpa.specializations || '[]') : []);
        const specMatch = cpaSpecs.some(spec =>
          relevantSpecs.some(rs => spec.toLowerCase().includes(rs))
        );
        score += specMatch ? 40 : 10;
      } else {
        // cpa-search matches everyone
        score += 30;
      }

      // Province proximity (0-20 pts)
      const smeLocation = (request.contactInfo?.province || request.contactInfo?.location || '').toLowerCase();
      const cpaProvince = (cpa.province || '').toLowerCase();
      if (smeLocation && cpaProvince && smeLocation.includes(cpaProvince)) {
        score += 20;
      } else if (cpaProvince) {
        score += 5;
      }

      // Experience level (0-15 pts)
      const years = cpa.years_experience || 0;
      if (years >= 15) score += 15;
      else if (years >= 10) score += 12;
      else if (years >= 5) score += 8;
      else score += 4;

      // Firm size fit (0-15 pts)
      const bizSize = (request.businessSize || '').toLowerCase();
      const firmSize = (cpa.firm_size || '').toLowerCase();
      const sizeCompatibility = {
        'startup': ['solo', 'small'],
        'small': ['solo', 'small', 'medium'],
        'medium': ['small', 'medium', 'large'],
        'large': ['medium', 'large']
      };
      if (sizeCompatibility[bizSize] && sizeCompatibility[bizSize].some(s => firmSize.includes(s))) {
        score += 15;
      } else {
        score += 5;
      }

      // Verification bonus (0-10 pts)
      if (cpa.verification_status === 'verified') {
        score += 10;
      }

      const matchScore = Math.min(100, score);
      const cpaSpecs = Array.isArray(cpa.specializations)
        ? cpa.specializations
        : (typeof cpa.specializations === 'string' ? JSON.parse(cpa.specializations || '[]') : []);

      return {
        id: String(cpa.id), // cpa_profiles.id — registry the matcher queries; notify resolves from cpa_profiles, not scraped_cpas
        name: `${cpa.first_name || ''} ${cpa.last_name || ''}`.trim() || cpa.firm_name || 'CPA',
        specializations: cpaSpecs,
        experience: cpa.years_experience || 0,
        frictionExpertise: request.painPoint || 'general',
        successRate: cpa.verification_status === 'verified' ? 90 : 75,
        avgTimeSavings: `${Math.max(10, (cpa.years_experience || 5) * 2)} hours/month`,
        avgCostSavings: `$${Math.max(2000, (cpa.years_experience || 5) * 400).toLocaleString()}/year`,
        location: `${cpa.city || ''}, ${cpa.province || ''}`.replace(/^, |, $/g, '') || 'Canada',
        availability: 'within_24h',
        matchScore: matchScore
      };
    };
    // Only CPAs who can take the work are matches (services/cpa-match-eligibility.js).
    const client = { province: request.contactInfo?.province, location: request.contactInfo?.location };
    const scoredCPAs = result.rows.filter(cpa => cpaEligibility(client, cpa).ok).map(scoreCPA);

    // Sort by score descending, take top 3 real third-party matches.
    const topMatches = scoredCPAs.sort((a, b) => b.matchScore - a.matchScore).slice(0, 3);
    // House fallback: append the canonical Arthur CPA ONLY when third-party matches < 3.
    // Appended after ranking, so it never competes for a ranked slot.
    if (topMatches.length < 3) {
      const fb = await findHouseFallbackCpa('FrictionMatch');
      if (fb && !topMatches.some(m => m.id === String(fb.id))) {
        topMatches.push(scoreCPA(fb));
        console.log(`[FrictionMatch] house fallback appended (third-party matches=${topMatches.length - 1})`);
      }
    }
    return topMatches;
  } catch (error) {
    console.error('Error generating friction-based matches:', error);
    return [];
  }
}

async function generateCPAClientMatches(request, frictionScore) {
  try {
    // Query recent SME friction requests that could match this CPA's specializations
    const cpaSpecs = request.specializations || [];
    const result = await pool.query(`
      SELECT request_id, pain_point, business_type, business_size,
             urgency_level, friction_score, contact_info, created_at
      FROM sme_friction_requests
      ORDER BY created_at DESC
      LIMIT 10
    `);

    if (result.rows.length === 0) {
      return [];
    }

    return result.rows.map(row => {
      const contactInfo = typeof row.contact_info === 'string'
        ? JSON.parse(row.contact_info || '{}')
        : (row.contact_info || {});
      return {
        industry: row.business_type || 'General',
        size: row.business_size || 'Small Business',
        painPoint: row.pain_point || 'general',
        urgency: row.urgency_level || 'soon',
        matchProbability: Math.min(95, (row.friction_score || 50) + 20),
        company: contactInfo.company || '',
        requestDate: row.created_at
      };
    }).slice(0, 5);
  } catch (error) {
    console.error('Error generating CPA client matches:', error);
    return [];
  }
}

async function storeFrictionMatches(requestId, matches) {
  for (const match of matches) {
    try {
      // Column was `designation` (does not exist) -> retargeted to the real
      // `specializations`(jsonb) column; the value already IS the specializations JSON.
      const insertQuery = `
        INSERT INTO friction_matches (
          request_id, cpa_id, cpa_name, specializations, match_score,
          friction_expertise, success_rate, avg_time_savings, avg_cost_savings,
          location, availability, status, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'pending', NOW());
      `;

      await pool.query(insertQuery, [
        requestId,
        match.id,
        match.name,
        JSON.stringify(match.specializations),
        match.matchScore,
        match.frictionExpertise,
        match.successRate,
        match.avgTimeSavings,
        match.avgCostSavings,
        match.location,
        match.availability
      ]);
      console.log(`[FrictionMatch] stored: request=${requestId} cpa=${match.id} (${match.name}) score=${match.matchScore}`);
    } catch (error) {
      // Per-match isolation + loud failure (was a loop-level swallow that aborted all matches).
      console.error(`[FrictionMatch] INSERT FAILED request=${requestId} cpa=${match.id}:`, error.message, error.detail || '');
    }
  }
}

async function enhanceMatchesWithRealtimeData(matches) {
  return matches.map(match => ({
    ...match,
    realTimeStatus: 'available',
    responseTime: '< 2 hours'
  }));
}

function generateNextSteps(matches) {
  return {
    immediate: 'Schedule consultation call with top-matched CPA',
    week1: 'Complete financial assessment and optimization plan',
    week2: 'Implement friction elimination strategies',
    ongoing: 'Monitor savings and continuous optimization'
  };
}

function calculateTotalTimeSaved(metrics) {
  const avgRequestsPerDay = (metrics.total_requests || 0) / 30;
  const avgTimeSavingsPerRequest = 20; // hours per month
  return Math.round(avgRequestsPerDay * avgTimeSavingsPerRequest * 30);
}

function calculateTotalCostSavings(metrics) {
  const avgRequestsPerDay = (metrics.total_requests || 0) / 30;
  const avgCostSavingsPerRequest = 3534; // dollars per year
  return Math.round(avgRequestsPerDay * avgCostSavingsPerRequest * 30);
}

// =====================================================
// CPA DASHBOARD API ENDPOINTS
// =====================================================

// CPA: Get my matches (leads)
app.get('/api/cpa/my-matches', authenticateToken, requireCPA, async (req, res) => {
  try {
    // Find the CPA's profile via user_id or email
    const profileResult = await pool.query(
      'SELECT * FROM cpa_profiles WHERE user_id = $1 OR email = $2 LIMIT 1',
      [req.user.userId, req.user.email]
    );

    if (profileResult.rows.length === 0) {
      return res.json({ success: true, matches: [], message: 'No CPA profile found' });
    }

    const cpaProfile = profileResult.rows[0];
    const cpaId = cpaProfile.cpa_id || String(cpaProfile.id);

    // Get friction matches for this CPA
    const matchesResult = await pool.query(`
      SELECT fm.*, sfr.pain_point, sfr.business_type, sfr.business_size,
             sfr.urgency_level, sfr.contact_info AS sme_contact, sfr.friction_score,
             sfr.created_at AS request_date
      FROM friction_matches fm
      LEFT JOIN sme_friction_requests sfr ON fm.request_id = sfr.request_id
      WHERE fm.cpa_id = $1
      ORDER BY fm.created_at DESC
    `, [cpaId]);

    res.json({ success: true, matches: matchesResult.rows });
  } catch (error) {
    console.error('CPA my-matches error:', error);
    res.status(500).json({ error: 'Failed to fetch matches', details: error.message });
  }
});

// CPA: Get my profile
app.get('/api/cpa/my-profile', authenticateToken, requireCPA, async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT * FROM cpa_profiles WHERE user_id = $1 OR email = $2 LIMIT 1',
      [req.user.userId, req.user.email]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'CPA profile not found' });
    }

    res.json({ success: true, profile: result.rows[0] });
  } catch (error) {
    console.error('CPA my-profile error:', error);
    res.status(500).json({ error: 'Failed to fetch profile', details: error.message });
  }
});

// CPA: Update my profile
app.put('/api/cpa/my-profile', authenticateToken, requireCPA, async (req, res) => {
  try {
    const { specializations, hourlyRate, firmName, province, city, phone } = req.body;

    const result = await pool.query(`
      UPDATE cpa_profiles SET
        specializations = COALESCE($1, designation),
        hourly_rate_min = COALESCE($2, hourly_rate_min),
        firm_name = COALESCE($3, firm_name),
        province = COALESCE($4, province),
        city = COALESCE($5, city),
        phone = COALESCE($6, phone),
        updated_date = NOW()
      WHERE user_id = $7 OR email = $8
      RETURNING *
    `, [
      specializations ? JSON.stringify(specializations) : null,
      hourlyRate || null,
      firmName || null,
      province || null,
      city || null,
      phone || null,
      req.user.userId,
      req.user.email
    ]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'CPA profile not found' });
    }

    res.json({ success: true, profile: result.rows[0] });
  } catch (error) {
    console.error('CPA update profile error:', error);
    res.status(500).json({ error: 'Failed to update profile', details: error.message });
  }
});

// CPA: Get my stats
app.get('/api/cpa/my-stats', authenticateToken, requireCPA, async (req, res) => {
  try {
    const profileResult = await pool.query(
      'SELECT * FROM cpa_profiles WHERE user_id = $1 OR email = $2 LIMIT 1',
      [req.user.userId, req.user.email]
    );

    if (profileResult.rows.length === 0) {
      return res.json({ success: true, stats: { totalMatches: 0, byStatus: {} } });
    }

    const cpaId = profileResult.rows[0].cpa_id || String(profileResult.rows[0].id);

    const statsResult = await pool.query(`
      SELECT
        COUNT(*) AS total_matches,
        COUNT(CASE WHEN status = 'presented' THEN 1 END) AS presented,
        COUNT(CASE WHEN status = 'contacted' THEN 1 END) AS contacted,
        COUNT(CASE WHEN status = 'meeting_scheduled' THEN 1 END) AS meetings,
        COUNT(CASE WHEN partnership_formed = true THEN 1 END) AS partnerships
      FROM friction_matches fm
      WHERE fm.cpa_id = $1
        AND NOT EXISTS (SELECT 1 FROM sme_friction_requests r WHERE r.request_id = fm.request_id AND (r.contact_info->>'email' ILIKE 'arthur@%' OR r.contact_info->>'email' ILIKE 'arthur+%' OR r.contact_info->>'email' ILIKE '%negotiateandwin%' OR r.contact_info->>'email' ILIKE '%akrosfinancial%' OR r.contact_info->>'email' ILIKE '%@test.%' OR r.contact_info->>'email' ILIKE '%@testcpa%' OR r.contact_info->>'email' ILIKE '%@example.%'))
    `, [cpaId]);

    const s = statsResult.rows[0];
    res.json({
      success: true,
      stats: {
        totalMatches: parseInt(s.total_matches) || 0,
        presented: parseInt(s.presented) || 0,
        contacted: parseInt(s.contacted) || 0,
        meetings: parseInt(s.meetings) || 0,
        partnerships: parseInt(s.partnerships) || 0,
        verificationStatus: profileResult.rows[0].verification_status
      }
    });
  } catch (error) {
    console.error('CPA my-stats error:', error);
    res.status(500).json({ error: 'Failed to fetch stats', details: error.message });
  }
});

// =====================================================
// AI POST-CLAIM FEATURE ROUTES
// =====================================================

// Generate AI Bio
app.post('/api/cpa/ai-bio', authenticateToken, requireCPA, async (req, res) => {
  try {
    const profile = await pool.query(
      `SELECT cp.*, sc.first_name as scraped_first, sc.last_name as scraped_last, sc.designation as scraped_designation, sc.city as scraped_city, sc.province as scraped_province, sc.firm_name as scraped_firm
       FROM cpa_profiles cp
       LEFT JOIN scraped_cpas sc ON sc.claimed_by = cp.user_id
       WHERE cp.user_id = $1`, [req.user.userId]
    );
    if (profile.rows.length === 0) return res.status(404).json({ error: 'Profile not found' });

    const p = profile.rows[0];
    const merged = {
      first_name: p.first_name || p.scraped_first,
      last_name: p.last_name || p.scraped_last,
      firm_name: p.firm_name || p.scraped_firm,
      city: p.city || p.scraped_city,
      province: p.province || p.scraped_province,
      designation: p.designation || p.scraped_designation,
      specializations: Array.isArray(p.specializations) ? p.specializations.join(', ') : (p.specializations || ''),
      years_experience: p.years_experience
    };

    const bio = await generateBio(merged, 'accountants');
    res.json({ success: true, bio });
  } catch (error) {
    console.error('AI bio error:', error.message);
    res.status(500).json({ error: 'Failed to generate bio' });
  }
});

// SEO / Profile Completeness Score
app.get('/api/cpa/seo-score', authenticateToken, requireCPA, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT cp.*, cs.tier as subscription_tier, sc.claim_status, sc.designation
       FROM cpa_profiles cp
       LEFT JOIN cpa_subscriptions cs ON cs.cpa_profile_id::text = cp.id::text
       LEFT JOIN scraped_cpas sc ON sc.claimed_by = cp.user_id
       WHERE cp.user_id = $1
       LIMIT 1`, [req.user.userId]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Profile not found' });

    const score = calculateSEOScore(result.rows[0]);
    res.json({ success: true, ...score });
  } catch (error) {
    console.error('SEO score error:', error.message);
    res.status(500).json({ error: 'Failed to calculate score' });
  }
});

// Generate Outreach Announcement Template
app.post('/api/cpa/outreach-template', authenticateToken, requireCPA, async (req, res) => {
  try {
    const profile = await pool.query(
      `SELECT cp.*, sc.first_name as scraped_first, sc.last_name as scraped_last, sc.designation as scraped_designation, sc.city as scraped_city, sc.province as scraped_province, sc.firm_name as scraped_firm
       FROM cpa_profiles cp
       LEFT JOIN scraped_cpas sc ON sc.claimed_by = cp.user_id
       WHERE cp.user_id = $1`, [req.user.userId]
    );
    if (profile.rows.length === 0) return res.status(404).json({ error: 'Profile not found' });

    const p = profile.rows[0];
    const merged = {
      first_name: p.first_name || p.scraped_first,
      last_name: p.last_name || p.scraped_last,
      firm_name: p.firm_name || p.scraped_firm,
      city: p.city || p.scraped_city,
      province: p.province || p.scraped_province,
      specializations: Array.isArray(p.specializations) ? p.specializations.join(', ') : (p.specializations || '')
    };

    const template = await generateOutreachTemplate(merged, 'accountants');
    res.json({ success: true, ...template });
  } catch (error) {
    console.error('Outreach template error:', error.message);
    res.status(500).json({ error: 'Failed to generate template' });
  }
});

// Save bio to profile
app.put('/api/cpa/bio', authenticateToken, requireCPA, async (req, res) => {
  try {
    const { bio } = req.body;
    if (!bio) return res.status(400).json({ error: 'Bio is required' });
    await pool.query('UPDATE cpa_profiles SET bio = $1, updated_date = NOW() WHERE user_id = $2', [bio, req.user.userId]);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Failed to save bio' });
  }
});

// =====================================================
// CBE REFERRAL — claimed CPAs refer their clients to Canada Business Exits
// =====================================================
const CBE_BACKEND_URL = process.env.CBE_BACKEND_URL || 'https://canadabusinessexits-backend-production.up.railway.app';

// =====================================================
// LIGHTWEIGHT CRM — unified Leads admin view (ACC)
// UNIONs contact_submissions + sme_friction_requests + manual_leads.
// LEFT JOINs lead_status overlay. Mirrors INV/CBE pattern.
// =====================================================
app.get('/api/admin/leads', async (req, res) => {
  try {
    const statusFilter = req.query.status || null;
    const typeFilter = req.query.type || null;
    const limit = Math.min(parseInt(req.query.limit) || 200, 500);

    const params = [];
    let whereExtra = '';
    if (statusFilter) {
      params.push(statusFilter);
      whereExtra += ` AND COALESCE(ls.status, 'new') = $${params.length}`;
    }
    if (typeFilter) {
      params.push(typeFilter);
      whereExtra += ` AND al.lead_type = $${params.length}`;
    }
    params.push(limit);
    const limitPh = `$${params.length}`;

    const sql = `
      WITH all_leads AS (
        SELECT 'contact_submission' AS lead_type,
               cs.id AS lead_id,
               cs.name, cs.email, cs.phone,
               cs.subject AS title, cs.message AS message,
               cs.source_page AS extra,
               cs.created_at AS submitted_at
        FROM contact_submissions cs

        UNION ALL

        SELECT 'sme_friction_request' AS lead_type,
               sfr.id AS lead_id,
               COALESCE((sfr.contact_info->>'name'), 'SME') AS name,
               (sfr.contact_info->>'email') AS email,
               (sfr.contact_info->>'phone') AS phone,
               COALESCE(sfr.pain_point, 'CPA matching request') AS title,
               sfr.pain_point AS message,
               COALESCE(sfr.business_type, '?') || ' / ' || COALESCE(sfr.business_size, '?') || ' / urgency: ' || COALESCE(sfr.urgency_level, '?') AS extra,
               sfr.created_at AS submitted_at
        FROM sme_friction_requests sfr

        UNION ALL

        SELECT 'manual_lead' AS lead_type,
               ml.id AS lead_id,
               ml.name, ml.email, ml.phone,
               COALESCE(ml.subject, ml.source) AS title,
               ml.message,
               ml.source AS extra,
               ml.created_at AS submitted_at
        FROM manual_leads ml
      )
      SELECT al.*,
             COALESCE(ls.status, 'new') AS status,
             ls.notes,
             ls.last_action_at,
             COALESCE(ls.last_action_at, al.submitted_at) AS sort_ts
      FROM all_leads al
      LEFT JOIN lead_status ls ON ls.lead_type = al.lead_type AND ls.lead_id = al.lead_id
      WHERE 1=1 ${whereExtra}
      ORDER BY sort_ts DESC NULLS LAST
      LIMIT ${limitPh}
    `;
    const r = await pool.query(sql, params);

    const counts = await pool.query(`
      WITH all_leads AS (
        SELECT 'contact_submission' AS lt, id AS lid FROM contact_submissions
        UNION ALL SELECT 'sme_friction_request', id FROM sme_friction_requests
        UNION ALL SELECT 'manual_lead', id FROM manual_leads
      )
      SELECT COALESCE(ls.status, 'new') AS status, COUNT(*)::int AS n
      FROM all_leads al LEFT JOIN lead_status ls ON ls.lead_type = al.lt AND ls.lead_id = al.lid
      GROUP BY status
    `);

    res.json({
      leads: r.rows,
      counts: counts.rows.reduce((acc, x) => { acc[x.status] = x.n; return acc; }, {}),
      total: r.rows.length,
    });
  } catch (error) {
    console.error('[Leads] List error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/admin/leads/:type/:id/status', async (req, res) => {
  try {
    const { type, id } = req.params;
    const { status, note } = req.body || {};
    if (!status && !note) return res.status(400).json({ error: 'status or note required' });
    const validTypes = ['contact_submission', 'sme_friction_request', 'manual_lead'];
    if (!validTypes.includes(type)) return res.status(400).json({ error: 'invalid lead_type' });
    const validStatuses = ['new', 'contacted', 'replied', 'demo_scheduled', 'paid', 'lost', 'spam'];
    if (status && !validStatuses.includes(status)) return res.status(400).json({ error: 'invalid status' });

    let appendNote = null;
    if (note) {
      const ts = new Date().toISOString().slice(0, 16).replace('T', ' ');
      appendNote = `${ts} • ${status ? `[${status}] ` : ''}${note}`;
    }

    const upsert = await pool.query(`
      INSERT INTO lead_status (lead_type, lead_id, status, notes, last_action_at, updated_at)
      VALUES ($1, $2, COALESCE($3, 'new'), $4, NOW(), NOW())
      ON CONFLICT (lead_type, lead_id) DO UPDATE SET
        status = COALESCE($3, lead_status.status),
        notes = CASE WHEN $4::text IS NULL THEN lead_status.notes
                     WHEN lead_status.notes IS NULL THEN $4::text
                     ELSE lead_status.notes || E'\n' || $4::text END,
        last_action_at = NOW(), updated_at = NOW()
      RETURNING *
    `, [type, id, status || null, appendNote]);
    res.json({ success: true, lead_status: upsert.rows[0] });
  } catch (error) {
    console.error('[Leads] Status update error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/admin/leads/manual', async (req, res) => {
  try {
    const { name, email, phone, source, subject, message } = req.body || {};
    if (!name && !email && !phone) return res.status(400).json({ error: 'at least one of name/email/phone required' });
    const r = await pool.query(`
      INSERT INTO manual_leads (name, email, phone, source, subject, message)
      VALUES ($1, $2, $3, COALESCE($4, 'manual'), $5, $6)
      RETURNING *
    `, [name || null, email || null, phone || null, source || null, subject || null, message || null]);
    res.json({ success: true, lead: r.rows[0] });
  } catch (error) {
    console.error('[Leads] Manual create error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/cpa/refer-to-cbe', authenticateToken, requireCPA, async (req, res) => {
  try {
    if (!process.env.CBE_REFERRAL_API_KEY) {
      console.error('[CBE referral] CBE_REFERRAL_API_KEY not configured');
      return res.status(503).json({ error: 'Referral feature not configured. Please contact support.' });
    }

    // Find the CPA's profile (mirrors /api/cpa/my-profile pattern)
    const profileResult = await pool.query(
      'SELECT * FROM cpa_profiles WHERE user_id = $1 OR email = $2 LIMIT 1',
      [req.user.userId, req.user.email]
    );
    if (profileResult.rows.length === 0) {
      return res.status(403).json({ error: 'Only claimed CPAs can refer clients to Canada Business Exits.' });
    }
    const cpa = profileResult.rows[0];

    // Validate inbound payload
    const {
      client_first_name, client_last_name, client_email, client_company,
      client_industry, client_province, revenue_range, referring_note,
    } = req.body || {};

    if (!client_first_name || !client_email) {
      return res.status(400).json({ error: 'Client first name and email are required.' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(client_email)) {
      return res.status(400).json({ error: 'Client email is not a valid email address.' });
    }

    // Build CBE payload
    const cbePayload = {
      client_first_name,
      client_last_name: client_last_name || null,
      client_email,
      client_company: client_company || null,
      client_industry: client_industry || null,
      client_province: client_province || null,
      revenue_range: revenue_range || null,
      referring_platform: 'ACC',
      referring_user_id: cpa.user_id,
      referring_user_email: cpa.email || req.user.email,
      referring_user_first_name: cpa.first_name || null,
      referring_user_last_name: cpa.last_name || null,
      referring_note: referring_note || null,
    };

    // POST to CBE
    let cbeResp, cbeJson;
    try {
      cbeResp = await fetch(`${CBE_BACKEND_URL}/api/intake/referral`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Referral-Key': process.env.CBE_REFERRAL_API_KEY,
        },
        body: JSON.stringify(cbePayload),
      });
      cbeJson = await cbeResp.json();
    } catch (fetchErr) {
      console.error('[CBE referral] Fetch error:', fetchErr.message);
      return res.status(502).json({ error: 'Could not reach the Canada Business Exits service. Please try again in a moment.' });
    }

    if (!cbeResp.ok) {
      console.error('[CBE referral] CBE rejected:', cbeResp.status, cbeJson);
      return res.status(cbeResp.status === 400 ? 400 : 502).json({
        error: cbeJson?.error || 'Referral could not be processed.',
      });
    }

    // Audit log (non-fatal — log even if it fails)
    try {
      await pool.query(
        `INSERT INTO cbe_referrals
         (cpa_user_id, cpa_profile_id, client_email, client_first_name, client_last_name,
          client_company, client_industry, client_province, revenue_range, referring_note,
          cbe_sme_id, was_new, cbe_response_status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [
          cpa.user_id, cpa.id, client_email, client_first_name, client_last_name || null,
          client_company || null, client_industry || null, client_province || null,
          revenue_range || null, referring_note || null,
          cbeJson.sme_id || null, cbeJson.was_new || false, cbeResp.status,
        ]
      );
    } catch (auditErr) {
      console.error('[CBE referral] Audit log insert error:', auditErr.message);
      // Continue — referral succeeded; only audit log failed
    }

    res.json({
      success: true,
      sme_id: cbeJson.sme_id,
      was_new: cbeJson.was_new,
      message: cbeJson.was_new
        ? 'Referral sent. Your client will receive a welcome email shortly.'
        : 'Your client is already in the Canada Business Exits pipeline from a previous referral.',
    });
  } catch (err) {
    console.error('[CBE referral] Error:', err.message);
    res.status(500).json({ error: 'Failed to send referral.' });
  }
});

// =====================================================
// ADMIN DASHBOARD API ENDPOINTS
// =====================================================

// Admin: Dashboard stats overview
app.get('/api/admin/dashboard-stats', async (req, res) => {
  try {
    // Exclude known test emails from counts. These 5 records were identified
    // on 2026-04-16 as polluting ACC dashboard metrics with non-real data.
    const TEST_EMAILS = `'test@cpa.com','arthur@negotiateandwin.com','arthur+cpa-app-test@negotiateandwin.com','akrosfinancial@gmail.com','sarah.johnson@testcpa.com','sarah.williams@testcpa.com'`;
    // Honest demand/match counts (P1-A.3): exclude self-test/seed requests and matches linked to them.
    const REQ_REAL = `(contact_info->>'email' NOT ILIKE 'arthur@%' AND contact_info->>'email' NOT ILIKE 'arthur+%' AND contact_info->>'email' NOT ILIKE '%negotiateandwin%' AND contact_info->>'email' NOT ILIKE '%akrosfinancial%' AND contact_info->>'email' NOT ILIKE '%@test.%' AND contact_info->>'email' NOT ILIKE '%@testcpa%' AND contact_info->>'email' NOT ILIKE '%@example.%')`;
    const MATCH_REAL = `NOT EXISTS (SELECT 1 FROM sme_friction_requests r WHERE r.request_id = fm.request_id AND (r.contact_info->>'email' ILIKE 'arthur@%' OR r.contact_info->>'email' ILIKE 'arthur+%' OR r.contact_info->>'email' ILIKE '%negotiateandwin%' OR r.contact_info->>'email' ILIKE '%akrosfinancial%' OR r.contact_info->>'email' ILIKE '%@test.%' OR r.contact_info->>'email' ILIKE '%@testcpa%' OR r.contact_info->>'email' ILIKE '%@example.%'))`;
    // Addition A: ACC demand lands in TWO pipelines — sme_friction_requests (friction forms) and
    // client_search_requests (find-cpa.html / match-cpas). The scorecard UNIONs both. CSR stores the
    // requester email in a plain text column, so the self-test predicate runs against `email` directly.
    // Self-test exclusion is pattern-based (an invariant); low-quality "junk" rows (e.g. all-digit local
    // parts, throwaway addresses) are NOT pattern-excludable and are curated manually in reporting, never
    // welded into this SQL.
    const CSR_REAL = `(email NOT ILIKE 'arthur@%' AND email NOT ILIKE 'arthur+%' AND email NOT ILIKE '%negotiateandwin%' AND email NOT ILIKE '%akrosfinancial%' AND email NOT ILIKE '%@test.%' AND email NOT ILIKE '%@testcpa%' AND email NOT ILIKE '%@example.%')`;
    const stats = await pool.query(`
      SELECT
        (SELECT COUNT(*) FROM users WHERE user_type = 'CPA' AND email NOT IN (${TEST_EMAILS})) AS total_cpas,
        (SELECT COUNT(*) FROM users WHERE user_type = 'SME' AND email NOT IN (${TEST_EMAILS})) AS total_smes,
        (SELECT COUNT(*) FROM sme_friction_requests WHERE ${REQ_REAL}) AS total_sme_requests,
        (SELECT COUNT(*) FROM client_search_requests WHERE ${CSR_REAL}) AS total_client_search_requests,
        ((SELECT COUNT(*) FROM sme_friction_requests WHERE ${REQ_REAL}) + (SELECT COUNT(*) FROM client_search_requests WHERE ${CSR_REAL})) AS total_demand_all,
        (SELECT COUNT(*) FROM friction_matches fm WHERE ${MATCH_REAL}) AS total_matches,
        (SELECT COUNT(*) FROM friction_matches fm WHERE partnership_formed = true AND ${MATCH_REAL}) AS total_partnerships,
        (SELECT COUNT(*) FROM cpa_friction_profiles) AS total_cpa_friction_profiles,
        (SELECT COUNT(*) FROM cpa_profiles WHERE verification_status = 'verified') AS verified_cpas,
        (SELECT COUNT(*) FROM users WHERE created_at >= NOW() - INTERVAL '7 days' AND email NOT IN (${TEST_EMAILS})) AS new_users_7d,
        (SELECT COUNT(*) FROM sme_friction_requests WHERE created_at >= NOW() - INTERVAL '7 days' AND ${REQ_REAL}) AS new_requests_7d,
        (SELECT COUNT(*) FROM client_search_requests WHERE created_at >= NOW() - INTERVAL '7 days' AND ${CSR_REAL}) AS new_client_requests_7d
    `);
    res.json({ success: true, stats: stats.rows[0] });
  } catch (error) {
    console.error('Admin stats error:', error);
    res.status(500).json({ error: 'Failed to fetch dashboard stats', details: error.message });
  }
});

// Admin: Paginated CPA list with optional status filter
app.get('/api/admin/cpas', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 20));
    const offset = (page - 1) * limit;
    const verified = req.query.verified; // 'true', 'false', or undefined (all)

    let whereClause = '';
    const params = [limit, offset];
    if (verified === 'true') {
      whereClause = "WHERE cp.verification_status = 'verified'";
    } else if (verified === 'false') {
      whereClause = "WHERE cp.verification_status != 'verified'";
    }

    const cpas = await pool.query(`
      SELECT cp.*, u.created_at AS user_created_at, u.last_login, u.is_active AS user_is_active
      FROM cpa_profiles cp
      LEFT JOIN users u ON cp.user_id = u.id
      ${whereClause}
      ORDER BY cp.created_date DESC NULLS LAST
      LIMIT $1 OFFSET $2
    `, params);

    const countResult = await pool.query(`
      SELECT COUNT(*) FROM cpa_profiles cp
      ${whereClause}
    `);

    res.json({
      success: true,
      cpas: cpas.rows,
      pagination: {
        page,
        limit,
        total: parseInt(countResult.rows[0].count),
        totalPages: Math.ceil(parseInt(countResult.rows[0].count) / limit),
      },
    });
  } catch (error) {
    console.error('Admin CPAs error:', error);
    res.status(500).json({ error: 'Failed to fetch CPAs', details: error.message });
  }
});

// Admin: Verify / unverify a CPA
app.post('/api/admin/cpas/:id/verify', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { verified } = req.body; // boolean

    const newStatus = (verified !== false) ? 'verified' : 'unverified';
    const result = await pool.query(`
      UPDATE cpa_profiles
      SET verification_status = $1, updated_date = NOW()
      WHERE id = $2
      RETURNING id, first_name, last_name, verification_status
    `, [newStatus, id]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'CPA profile not found' });
    }

    // Send verification congratulations email if newly verified
    if (newStatus === 'verified') {
      const cpa = result.rows[0];
      // Look up full profile for email
      const fullProfile = await pool.query('SELECT * FROM cpa_profiles WHERE id = $1', [id]);
      if (fullProfile.rows.length > 0 && fullProfile.rows[0].email) {
        sendCPAVerificationEmail(fullProfile.rows[0]).catch(err => {
          console.error('Verification email error (non-fatal):', err.message);
        });
      }
    }

    res.json({ success: true, cpa: result.rows[0] });
  } catch (error) {
    console.error('Admin verify CPA error:', error);
    res.status(500).json({ error: 'Failed to update CPA verification', details: error.message });
  }
});

// Admin: Recent friction elimination submissions
app.get('/api/admin/submissions', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 20));
    const result = await pool.query(`
      SELECT request_id, pain_point, business_type, business_size,
             urgency_level, friction_score, contact_info, created_at
      FROM sme_friction_requests
      ORDER BY created_at DESC
      LIMIT $1
    `, [limit]);

    res.json({ success: true, submissions: result.rows });
  } catch (error) {
    console.error('Admin submissions error:', error);
    res.status(500).json({ error: 'Failed to fetch submissions', details: error.message });
  }
});

// Admin: Recent match activity
app.get('/api/admin/matches', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 20));
    const result = await pool.query(`
      SELECT fm.match_id, fm.request_id, fm.cpa_name, fm.match_score,
             fm.friction_expertise, fm.status, fm.partnership_formed, fm.created_at,
             sfr.pain_point, sfr.business_type, sfr.contact_info
      FROM friction_matches fm
      LEFT JOIN sme_friction_requests sfr ON fm.request_id = sfr.request_id
      ORDER BY fm.created_at DESC
      LIMIT $1
    `, [limit]);

    res.json({ success: true, matches: result.rows });
  } catch (error) {
    console.error('Admin matches error:', error);
    res.status(500).json({ error: 'Failed to fetch matches', details: error.message });
  }
});

// =====================================================
// OUTREACH CAMPAIGN API ENDPOINTS (Admin)
// =====================================================

// Create campaign
app.post('/api/admin/outreach/campaigns', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const campaign = await outreachEngine.createCampaign(req.body);
    res.json({ success: true, campaign });
  } catch (error) {
    console.error('Create campaign error:', error);
    res.status(500).json({ error: 'Failed to create campaign', details: error.message });
  }
});

// List campaigns
app.get('/api/admin/outreach/campaigns', async (req, res) => {
  try {
    const campaigns = await outreachEngine.listCampaigns();
    res.json({ success: true, campaigns });
  } catch (error) {
    console.error('List campaigns error:', error);
    res.status(500).json({ error: 'Failed to list campaigns', details: error.message });
  }
});

// Get campaign details
app.get('/api/admin/outreach/campaigns/:id', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const campaign = await outreachEngine.getCampaign(parseInt(req.params.id));
    if (!campaign) return res.status(404).json({ error: 'Campaign not found' });
    res.json({ success: true, campaign });
  } catch (error) {
    console.error('Get campaign error:', error);
    res.status(500).json({ error: 'Failed to get campaign', details: error.message });
  }
});

// Update campaign
app.put('/api/admin/outreach/campaigns/:id', async (req, res) => {
  try {
    const campaign = await outreachEngine.updateCampaign(parseInt(req.params.id), req.body);
    res.json({ success: true, campaign });
  } catch (error) {
    console.error('Update campaign error:', error);
    res.status(500).json({ error: 'Failed to update campaign', details: error.message });
  }
});

// Launch campaign
app.post('/api/admin/outreach/campaigns/:id/launch', async (req, res) => {
  try {
    const result = await outreachEngine.launchCampaign(parseInt(req.params.id));
    res.json({ success: true, ...result });
  } catch (error) {
    console.error('Launch campaign error:', error);
    res.status(500).json({ error: 'Failed to launch campaign', details: error.message });
  }
});

// Pause campaign
app.post('/api/admin/outreach/campaigns/:id/pause', async (req, res) => {
  try {
    await outreachEngine.pauseCampaign(parseInt(req.params.id));
    res.json({ success: true, message: 'Campaign paused' });
  } catch (error) {
    console.error('Pause campaign error:', error);
    res.status(500).json({ error: 'Failed to pause campaign', details: error.message });
  }
});

// Preview campaign template
app.post('/api/admin/outreach/campaigns/:id/preview', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const preview = await outreachEngine.previewTemplate(parseInt(req.params.id));
    res.json({ success: true, preview });
  } catch (error) {
    console.error('Preview campaign error:', error);
    res.status(500).json({ error: 'Failed to preview campaign', details: error.message });
  }
});

// Test send campaign
app.post('/api/admin/outreach/campaigns/:id/test-send', async (req, res) => {
  try {
    const testEmail = req.body.email || req.user.email;
    const result = await outreachEngine.testSend(parseInt(req.params.id), testEmail);
    res.json({ success: true, result, sentTo: testEmail });
  } catch (error) {
    console.error('Test send error:', error);
    res.status(500).json({ error: 'Failed to send test email', details: error.message });
  }
});

// A/B subject variant stats
app.get('/api/admin/outreach/campaigns/:id/variants', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const variants = await outreachEngine.getVariantStats(parseInt(req.params.id));
    res.json({ success: true, variants });
  } catch (error) {
    console.error('Variant stats error:', error);
    res.status(500).json({ error: 'Failed to get variant stats', details: error.message });
  }
});

// Browse scraped CPAs (admin)
app.get('/api/admin/outreach/scraped-cpas', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { province, city, page = 1, limit = 50 } = req.query;
    const offset = (Math.max(1, parseInt(page)) - 1) * Math.min(100, parseInt(limit) || 50);
    const params = [];
    const conditions = [];
    let paramIdx = 1;

    if (province) { conditions.push(`province = $${paramIdx++}`); params.push(province); }
    if (city) { conditions.push(`city ILIKE $${paramIdx++}`); params.push(`%${city}%`); }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const lim = Math.min(100, parseInt(limit) || 50);
    params.push(lim, offset);

    const result = await pool.query(
      `SELECT * FROM scraped_cpas ${where} ORDER BY scraped_at DESC LIMIT $${paramIdx++} OFFSET $${paramIdx}`,
      params
    );
    const countResult = await pool.query(`SELECT COUNT(*) FROM scraped_cpas ${where}`, params.slice(0, -2));

    res.json({ success: true, cpas: result.rows, total: parseInt(countResult.rows[0].count), page: parseInt(page) });
  } catch (error) {
    console.error('Browse scraped CPAs error:', error);
    res.status(500).json({ error: 'Failed to browse scraped CPAs', details: error.message });
  }
});

// Browse scraped SMEs (admin)
app.get('/api/admin/outreach/scraped-smes', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { province, industry, page = 1, limit = 50 } = req.query;
    const offset = (Math.max(1, parseInt(page)) - 1) * Math.min(100, parseInt(limit) || 50);
    const params = [];
    const conditions = [];
    let paramIdx = 1;

    if (province) { conditions.push(`province = $${paramIdx++}`); params.push(province); }
    if (industry) { conditions.push(`industry ILIKE $${paramIdx++}`); params.push(`%${industry}%`); }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const lim = Math.min(100, parseInt(limit) || 50);
    params.push(lim, offset);

    const result = await pool.query(
      `SELECT * FROM scraped_smes ${where} ORDER BY scraped_at DESC LIMIT $${paramIdx++} OFFSET $${paramIdx}`,
      params
    );
    const countResult = await pool.query(`SELECT COUNT(*) FROM scraped_smes ${where}`, params.slice(0, -2));

    res.json({ success: true, smes: result.rows, total: parseInt(countResult.rows[0].count), page: parseInt(page) });
  } catch (error) {
    console.error('Browse scraped SMEs error:', error);
    res.status(500).json({ error: 'Failed to browse scraped SMEs', details: error.message });
  }
});

// Bulk SME export for cross-platform sync (no auth — internal use)
app.get('/api/admin/sme/export', async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit) || 5000, 10000);
    const offset = parseInt(req.query.offset) || 0;
    const result = await pool.query(
      `SELECT business_name, contact_name, contact_email, industry, naics_code, province, city, website, phone, enrichment_source, source
       FROM scraped_smes
       WHERE contact_email IS NOT NULL AND contact_email != '' AND status != 'invalid'
       ORDER BY id ASC LIMIT $1 OFFSET $2`,
      [limit, offset]
    );
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Outreach stats
// Recent conversions: users who claimed profiles or registered via applications
app.get('/api/admin/recent-signups', async (req, res) => {
  try {
    const claims = await pool.query(`
      SELECT u.id, u.email, u.created_at, sc.full_name, sc.firm_name, sc.province, sc.city, sc.claim_status
      FROM users u
      LEFT JOIN scraped_cpas sc ON sc.claimed_by = u.id
      WHERE u.created_at > NOW() - INTERVAL '14 days'
      ORDER BY u.created_at DESC LIMIT 20
    `);
    const apps = await pool.query(`SELECT id, full_name, email, firm_name, province, status, submitted_at FROM cpa_applications ORDER BY submitted_at DESC LIMIT 10`);
    const regs = await pool.query(`SELECT cpa_id, first_name, last_name, email, firm_name, province, created_date FROM cpa_profiles ORDER BY created_date DESC LIMIT 10`);
    res.json({ recent_claims: claims.rows, recent_applications: apps.rows, recent_registrations: regs.rows });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/admin/outreach/stats', async (req, res) => {
  try {
    const stats = await outreachEngine.getOverallStats();
    res.json({ success: true, stats });
  } catch (error) {
    console.error('Outreach stats error:', error);
    res.status(500).json({ error: 'Failed to get outreach stats', details: error.message });
  }
});

// Outreach quality — bounce/complaint rates for 24h, 7d, 30d
app.get('/api/admin/outreach/quality', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const windows = ['24 hours', '7 days', '30 days'];
    const labels = ['24h', '7d', '30d'];
    const quality = {};

    for (let i = 0; i < windows.length; i++) {
      const result = await pool.query(`
        SELECT
          COUNT(*) FILTER (WHERE status = 'bounced') AS bounced,
          COUNT(*) FILTER (WHERE status = 'complained') AS complained,
          COUNT(*) AS total
        FROM outreach_emails
        WHERE sent_at >= NOW() - INTERVAL '${windows[i]}'
          AND status IN ('sent','delivered','opened','clicked','bounced','complained')
      `);
      const row = result.rows[0];
      const total = parseInt(row.total, 10);
      const bounced = parseInt(row.bounced, 10);
      const complained = parseInt(row.complained, 10);
      quality[labels[i]] = {
        total,
        bounced,
        complained,
        bounce_rate: total > 0 ? (bounced / total * 100).toFixed(2) + '%' : '0.00%',
        complaint_rate: total > 0 ? (complained / total * 100).toFixed(2) + '%' : '0.00%',
      };
    }

    res.json({ success: true, quality, threshold: '5% bounce rate triggers auto-pause' });
  } catch (error) {
    res.status(500).json({ error: 'Failed to get quality metrics', details: error.message });
  }
});

// ZeroBounce validation stats
app.get('/api/admin/validation-analysis', async (req, res) => {
  try {
    const byEnrichmentSource = await pool.query(`
      SELECT l.enrichment_source,
        ev.status as zb_status,
        COUNT(*) as count
      FROM email_validations ev
      JOIN scraped_cpas l ON COALESCE(l.enriched_email, l.email) = ev.email
      GROUP BY l.enrichment_source, ev.status
      ORDER BY l.enrichment_source, count DESC
    `);
    const byProvince = await pool.query(`
      SELECT l.province,
        ev.status as zb_status,
        COUNT(*) as count
      FROM email_validations ev
      JOIN scraped_cpas l ON COALESCE(l.enriched_email, l.email) = ev.email
      GROUP BY l.province, ev.status
      ORDER BY l.province, count DESC
    `);
    const bySource = await pool.query(`
      SELECT l.source,
        ev.status as zb_status,
        COUNT(*) as count
      FROM email_validations ev
      JOIN scraped_cpas l ON COALESCE(l.enriched_email, l.email) = ev.email
      GROUP BY l.source, ev.status
      ORDER BY l.source, count DESC
    `);
    res.json({ success: true, byEnrichmentSource: byEnrichmentSource.rows, byProvince: byProvince.rows, byScraperSource: bySource.rows });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/admin/validation-stats', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT status, COUNT(*) AS count FROM email_validations GROUP BY status ORDER BY count DESC`
    );
    const total = result.rows.reduce((sum, r) => sum + parseInt(r.count), 0);
    res.json({ success: true, total, statuses: result.rows });
  } catch (error) {
    res.status(500).json({ error: 'Failed to get validation stats', details: error.message });
  }
});

// Clicked professionals — who clicked but didn't claim
app.get('/api/admin/clicked-no-claim', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT oe.recipient_email, oe.recipient_name, MAX(oe.clicked_at) AS clicked_at, MIN(oe.unsubscribe_token) AS unsubscribe_token,
             MAX(sc.first_name) AS first_name, MAX(sc.last_name) AS last_name, MAX(sc.firm_name) AS firm_name,
             MAX(sc.city) AS city, MAX(sc.province) AS province, MAX(sc.designation) AS designation, MIN(sc.claim_status) AS claim_status
      FROM outreach_emails oe
      LEFT JOIN scraped_cpas sc ON sc.id = oe.recipient_id
      WHERE oe.clicked_at IS NOT NULL
        AND (sc.claim_status IS NULL OR sc.claim_status != 'claimed')
      GROUP BY oe.recipient_email, oe.recipient_name
      ORDER BY clicked_at DESC
    `);
    res.json({ success: true, count: result.rows.length, professionals: result.rows });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Tag clicked SMEs as client prospects
app.post('/api/admin/tag-sme-prospects', async (req, res) => {
  try {
    // Add crm_tag column if it doesn't exist
    await pool.query(`ALTER TABLE scraped_smes ADD COLUMN IF NOT EXISTS crm_tag VARCHAR(50)`).catch(() => {});

    // Find SMEs who clicked outreach emails
    const result = await pool.query(`
      SELECT DISTINCT oe.recipient_email, oe.recipient_name, oe.recipient_id
      FROM outreach_emails oe
      WHERE oe.clicked_at IS NOT NULL AND oe.recipient_type = 'sme'
    `);

    let tagged = 0;
    for (const r of result.rows) {
      try {
        await pool.query(
          `UPDATE scraped_smes SET crm_tag = 'sme_client_prospect' WHERE id = $1 OR email = $2`,
          [r.recipient_id, r.recipient_email]
        );
        tagged++;
      } catch (e) { console.error('[CRM] Failed to tag SME record:', e.message); }
    }

    res.json({ success: true, tagged, total_clicked: result.rows.length });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ZeroBounce bulk purge — validates all enriched CPAs without cached validation
app.post('/api/admin/zerobounce-purge', async (req, res) => {
  const limit = parseInt(req.query.limit) || 500;
  const apiKey = process.env.ZEROBOUNCE_API_KEY;
  if (!apiKey) return res.status(400).json({ error: 'ZEROBOUNCE_API_KEY not configured' });

  res.json({ success: true, message: `ZeroBounce purge started (limit: ${limit})` });

  try {
    const unvalidated = await pool.query(
      `SELECT l.id, COALESCE(l.enriched_email, l.email) as email, l.crm_status
       FROM scraped_cpas l
       WHERE COALESCE(l.enriched_email, l.email) IS NOT NULL
         AND COALESCE(l.enriched_email, l.email) != ''
         AND NOT EXISTS (
           SELECT 1 FROM email_validations ev
           WHERE ev.email = COALESCE(l.enriched_email, l.email)
             AND ev.validated_at > NOW() - INTERVAL '30 days'
         )
         AND (l.crm_status IN ('enriched', 'raw_import') OR l.crm_status IS NULL)
       ORDER BY
         CASE WHEN l.crm_status = 'enriched' THEN 0 ELSE 1 END,
         l.scraped_at ASC
       LIMIT $1`,
      [limit]
    );

    console.log(`[ZB-Purge] Starting purge of ${unvalidated.rows.length} unvalidated CPAs...`);
    let validated = 0, invalid = 0, errors = 0;

    for (const row of unvalidated.rows) {
      try {
        const result = await outreachEngine._validateEmail(row.email);
        validated++;

        if (result.valid && row.crm_status === 'enriched') {
          try {
            await crm.transition(row.id, 'validated', {
              triggeredBy: 'zerobounce_purge',
              metadata: { zb_status: result.status, zb_sub_status: result.sub_status }
            });
          } catch (e) { console.error(`[ZB-Purge] CRM transition to validated failed for ${row.email}:`, e.message); }
        } else if (!result.valid) {
          invalid++;
          try {
            await crm.transition(row.id, 'invalid', {
              triggeredBy: 'zerobounce_purge',
              metadata: { zb_status: result.status, zb_sub_status: result.sub_status }
            });
          } catch (e) { console.error(`[ZB-Purge] CRM transition to invalid failed for ${row.email}:`, e.message); }
        }

        await new Promise(r => setTimeout(r, 500));
        if (validated % 50 === 0) {
          console.log(`[ZB-Purge] Progress: ${validated}/${unvalidated.rows.length} validated, ${invalid} invalid`);
        }
      } catch (err) {
        errors++;
        console.error(`[ZB-Purge] Error validating ${row.email}: ${err.message}`);
      }
    }

    console.log(`[ZB-Purge] Complete: ${validated} validated, ${invalid} invalid, ${errors} errors`);
  } catch (err) {
    console.error('[ZB-Purge] Fatal error:', err.message);
  }
});

// =====================================================
// PUBLIC OUTREACH ENDPOINTS
// =====================================================

// Resend webhook signature verification (svix-format).
// Returns true if secret unset (back-compat during rollout).
function verifyResendSignature(req, signingSecret) {
  if (!signingSecret) {
    console.warn('[Webhook] RESEND_WEBHOOK_SIGNING_SECRET not set — skipping verification');
    return true;
  }
  const svixId = req.headers['svix-id'];
  const svixTimestamp = req.headers['svix-timestamp'];
  const svixSignature = req.headers['svix-signature'];
  if (!svixId || !svixTimestamp || !svixSignature) {
    // The hourly WebhookHealth job (ACC backend) sends an unsigned POST on purpose to
    // prove this guard still returns 401. It marks itself with X-Webhook-Probe, so log
    // it as info instead of an error. The request is still rejected either way.
    if (req.headers['x-webhook-probe'] === 'signature-guard') {
      console.log('[Webhook] unsigned guard probe rejected (expected)');
    } else {
      console.error('[Webhook] missing svix headers');
    }
    return false;
  }
  const tsAge = Math.abs(Math.floor(Date.now() / 1000) - parseInt(svixTimestamp, 10));
  if (tsAge > 300) { console.error(`[Webhook] timestamp out of window (${tsAge}s)`); return false; }
  const body = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : (typeof req.body === 'string' ? req.body : JSON.stringify(req.body));
  const signedContent = `${svixId}.${svixTimestamp}.${body}`;
  const secretBytes = Buffer.from(signingSecret.replace(/^whsec_/, ''), 'base64');
  const expected = crypto.createHmac('sha256', secretBytes).update(signedContent).digest('base64');
  for (const entry of svixSignature.split(' ')) {
    const [version, sig] = entry.split(',');
    if (version === 'v1' && sig === expected) return true;
  }
  console.error('[Webhook] signature mismatch');
  return false;
}

// Resend webhook handler. Uses express.raw so signature verification can run on the
// untouched body bytes; we JSON.parse manually after verification passes.
app.post('/api/webhooks/resend', express.raw({ type: 'application/json' }), async (req, res) => {
  try {
    if (!verifyResendSignature(req, process.env.RESEND_WEBHOOK_SIGNING_SECRET)) {
      return res.status(401).json({ error: 'invalid signature' });
    }
    const parsed = Buffer.isBuffer(req.body) ? JSON.parse(req.body.toString('utf8')) : req.body;
    req.body = parsed; // downstream code reads req.body
    await outreachEngine.handleResendWebhook(req.body);

    // Wire Resend events into CRM pipeline transitions
    const { type, data } = req.body || {};
    if (data?.email_id && (type === 'email.opened' || type === 'email.clicked')) {
      try {
        const recipientRow = await pool.query(
          `SELECT recipient_email FROM outreach_emails WHERE resend_email_id = $1 LIMIT 1`,
          [data.email_id]
        );
        const recipientEmail = recipientRow.rows[0]?.recipient_email;
        if (recipientEmail) {
          const prof = await pool.query(
            `SELECT id, crm_status FROM scraped_cpas WHERE enriched_email = $1 OR email = $1 LIMIT 1`,
            [recipientEmail]
          );
          if (prof.rows.length > 0 && ['contacted', 'validated', 'enriched'].includes(prof.rows[0].crm_status)) {
            await crm.transition(prof.rows[0].id, 'engaged', {
              triggeredBy: 'resend_webhook',
              metadata: { event: type, email_id: data.email_id }
            });
            console.log(`[CRM] ${type} → engaged transition for cpa ${prof.rows[0].id} (${recipientEmail})`);
          }
        }
      } catch (crmErr) {
        console.error('[CRM] Webhook transition error:', crmErr.message);
      }
    }

    res.json({ received: true });
  } catch (error) {
    console.error('Resend webhook error:', error);
    res.status(500).json({ error: 'Webhook processing failed' });
  }
});

// Inbound mail ingestion endpoint (Section 4.0 of campaign brief v1.7).
// Receives parsed mail from the ACC IMAP polling cron via HMAC-signed POST.
// Writes one row to inbound_messages; classifier (Section 4.10) processes asynchronously.
//
// HMAC contract (shared by /api/inbound POST and /api/inbound-summary GET):
//   canonical = `${timestamp}.${payload}`
//   - For POST, payload = raw request body
//   - For GET, payload = `${method} ${path}?${query}` (e.g., `GET /api/inbound-summary?since=2026-05-07T00:00:00Z`)
//   signature = hex(HMAC-SHA256(secret, canonical))
//   Headers: X-Inbound-Signature: <hex>, X-Inbound-Timestamp: <unix-seconds>
function _verifyInboundSignature(secret, ts, sig, canonicalPayload) {
  if (!secret) return { ok: false, reason: 'INBOUND_WEBHOOK_SECRET not configured' };
  if (!sig || !ts) return { ok: false, reason: 'missing signature headers' };
  const tsAge = Math.abs(Math.floor(Date.now() / 1000) - parseInt(ts, 10));
  if (!Number.isFinite(tsAge) || tsAge > 300) return { ok: false, reason: 'stale or invalid timestamp' };
  const expected = crypto.createHmac('sha256', secret).update(`${ts}.${canonicalPayload}`).digest('hex');
  let sigBuf, expectedBuf;
  try {
    sigBuf = Buffer.from(sig, 'hex');
    expectedBuf = Buffer.from(expected, 'hex');
  } catch (e) {
    return { ok: false, reason: 'malformed signature' };
  }
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return { ok: false, reason: 'signature mismatch' };
  }
  return { ok: true };
}

app.post('/api/inbound', express.raw({ type: 'application/json', limit: '10mb' }), async (req, res) => {
  try {
    const rawBody = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : (typeof req.body === 'string' ? req.body : JSON.stringify(req.body));
    const verify = _verifyInboundSignature(
      process.env.INBOUND_WEBHOOK_SECRET,
      req.headers['x-inbound-timestamp'],
      req.headers['x-inbound-signature'],
      rawBody
    );
    if (!verify.ok) {
      console.error('[Inbound] auth failure:', verify.reason);
      return res.status(401).json({ error: 'unauthorized' });
    }
    let payload;
    try {
      payload = JSON.parse(rawBody);
    } catch (e) {
      console.error('[Inbound] JSON parse error:', e.message);
      return res.status(400).json({ error: 'malformed JSON' });
    }
    const { from_email, to_email, subject, body_text, body_html, message_id, received_at } = payload;
    if (!from_email || !to_email || !message_id || !received_at) {
      return res.status(400).json({ error: 'missing required fields (from_email, to_email, message_id, received_at)' });
    }
    const result = await pool.query(
      `INSERT INTO inbound_messages
         (platform, from_email, to_email, subject, body_text, body_html, message_id, received_at)
       VALUES ('acc', $1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (message_id) DO NOTHING
       RETURNING id`,
      [from_email, to_email, subject || null, body_text || '', body_html || null, message_id, received_at]
    );
    if (result.rowCount === 0) {
      return res.json({ received: true, duplicate: true });
    }
    res.json({ received: true, id: result.rows[0].id });
  } catch (error) {
    console.error('[Inbound] processing error:', error);
    res.status(500).json({ error: 'inbound processing failed' });
  }
});

// Inbound summary stats endpoint — read by the ACC twice-daily summary cron.
// HMAC contract: canonical payload is `GET ${path}?${query}` (no body).
app.get('/api/inbound-summary', async (req, res) => {
  try {
    const queryString = req.url.includes('?') ? req.url.substring(req.url.indexOf('?') + 1) : '';
    const canonical = `GET ${req.path}?${queryString}`;
    const verify = _verifyInboundSignature(
      process.env.INBOUND_WEBHOOK_SECRET,
      req.headers['x-inbound-timestamp'],
      req.headers['x-inbound-signature'],
      canonical
    );
    if (!verify.ok) {
      console.error('[InboundSummary] auth failure:', verify.reason);
      return res.status(401).json({ error: 'unauthorized' });
    }
    const since = req.query.since;
    if (!since || isNaN(Date.parse(since))) {
      return res.status(400).json({ error: 'missing or invalid `since` parameter (ISO 8601)' });
    }
    const totals = await pool.query(
      `SELECT
         COUNT(*)::int AS total,
         COUNT(*) FILTER (WHERE classification_status = 'pending')::int AS pending,
         COUNT(*) FILTER (WHERE classification_status = 'pending' AND received_at < NOW() - INTERVAL '4 hours')::int AS pending_sla_breach,
         COUNT(*) FILTER (WHERE classification_decision = 'breakdown')::int AS breakdown,
         COUNT(*) FILTER (WHERE classification_decision = 'unsubscribe')::int AS unsubscribe,
         COUNT(*) FILTER (WHERE classification_decision = 'touch7_in')::int AS touch7_in,
         COUNT(*) FILTER (WHERE classification_decision = 'touch7_out')::int AS touch7_out,
         COUNT(*) FILTER (WHERE classification_decision = 'manual')::int AS manual,
         COUNT(*) FILTER (WHERE classification_status = 'manual_review')::int AS manual_review,
         COUNT(*) FILTER (WHERE classification_status = 'suppressed')::int AS suppressed
       FROM inbound_messages
       WHERE received_at >= $1`,
      [since]
    );
    const pendingBreakdowns = await pool.query(
      `SELECT recipient_email, replied_at,
              SUBSTRING(breakdown_payload FROM 1 FOR 300) AS payload_preview
       FROM breakdown_replies
       WHERE status = 'pending_arthur_approval'
       ORDER BY replied_at ASC
       LIMIT 5`
    ).then(r => r.rows).catch(() => []);
    res.json({ platform: 'acc', since, ...totals.rows[0], pending_breakdowns: pendingBreakdowns });
  } catch (error) {
    console.error('[InboundSummary] error:', error);
    res.status(500).json({ error: 'summary failed' });
  }
});

// Daily digest feed. Same HMAC contract as /api/inbound-summary. ACC reads its
// own feed in-process; this route exists so the LAW/INV ports serve the same
// shape to the ACC-hosted collector (services/daily-digest.js fetchPeerFeed).
app.get('/api/daily-digest/feed', async (req, res) => {
  try {
    const queryString = req.url.includes('?') ? req.url.substring(req.url.indexOf('?') + 1) : '';
    const canonical = `GET ${req.path}?${queryString}`;
    const verify = _verifyInboundSignature(
      process.env.INBOUND_WEBHOOK_SECRET,
      req.headers['x-inbound-timestamp'],
      req.headers['x-inbound-signature'],
      canonical
    );
    if (!verify.ok) {
      console.error('[DailyDigestFeed] auth failure:', verify.reason);
      return res.status(401).json({ error: 'unauthorized' });
    }
    const since = req.query.since;
    if (!since || isNaN(Date.parse(since))) {
      return res.status(400).json({ error: 'missing or invalid `since` parameter (ISO 8601)' });
    }
    const feed = await dailyDigest.collectLocalFeed(pool, new Date(since).toISOString());
    res.json(feed);
  } catch (error) {
    console.error('[DailyDigestFeed] error:', error);
    res.status(500).json({ error: 'feed failed' });
  }
});

// Breakdown test endpoint (Section 4.1 of campaign brief v1.7).
// HMAC-protected. Given a recipient_id, returns the would-be breakdown payload
// WITHOUT sending. Used to populate the 20-profile rubric review file before
// flipping BREAKDOWN_AUTO_REPLY_ENABLED in production.
app.get('/api/breakdown-test', async (req, res) => {
  try {
    const queryString = req.url.includes('?') ? req.url.substring(req.url.indexOf('?') + 1) : '';
    const canonical = `GET ${req.path}?${queryString}`;
    const verify = _verifyInboundSignature(
      process.env.INBOUND_WEBHOOK_SECRET,
      req.headers['x-inbound-timestamp'],
      req.headers['x-inbound-signature'],
      canonical
    );
    if (!verify.ok) {
      console.error('[BreakdownTest] auth failure:', verify.reason);
      return res.status(401).json({ error: 'unauthorized' });
    }
    const recipientId = parseInt(req.query.recipient_id, 10);
    if (!Number.isInteger(recipientId) || recipientId <= 0) {
      return res.status(400).json({ error: 'recipient_id must be a positive integer' });
    }
    const r = await pool.query(`SELECT * FROM scraped_cpas WHERE id = $1 LIMIT 1`, [recipientId]);
    if (r.rows.length === 0) return res.status(404).json({ error: 'recipient not found' });
    const recipient = r.rows[0];
    const breakdown = require('./services/breakdown');
    const scoreResult = breakdown.score(recipient);
    const composed = breakdown.compose(scoreResult, recipient);
    res.json({
      platform: scoreResult.platform,
      recipient: {
        id: recipient.id,
        full_name: recipient.full_name,
        email: recipient.enriched_email || recipient.email,
        designation: recipient.designation,
        firm_name: recipient.firm_name,
        city: recipient.city,
        province: recipient.province
      },
      score: scoreResult,
      compose: composed
    });
  } catch (error) {
    console.error('[BreakdownTest] error:', error);
    res.status(500).json({ error: 'breakdown test failed' });
  }
});

// Public founding-cohort state for the /founding frontend page (Section 4.8).
// No auth — public-facing data only (cap, filled, remaining, success_fee_pct).
// Same single-source-of-truth as the email merge tags so /founding and email
// can never drift.
app.get('/api/public/founding', async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    res.set('Access-Control-Allow-Origin', '*');
    const r = await pool.query(
      `SELECT cap, current_count, pricing_lock_months, success_fee_pct
       FROM founding_cohort_config WHERE platform = $1`,
      ['acc']
    );
    if (r.rows.length === 0) {
      return res.json({ platform: 'acc', cap: 50, filled: 0, remaining: 50, pricing_lock_months: 24, success_fee_pct: null });
    }
    const row = r.rows[0];
    const filled = row.current_count || 0;
    const cap = row.cap || 0;
    res.json({
      platform: 'acc',
      cap,
      filled,
      remaining: Math.max(0, cap - filled),
      pricing_lock_months: row.pricing_lock_months || 24,
      success_fee_pct: row.success_fee_pct == null ? null : Number(row.success_fee_pct)
    });
  } catch (error) {
    console.error('[FoundingPublic] error:', error);
    res.status(500).json({ error: 'failed to read founding state' });
  }
});

// Inbound poller health (ACC-only). Reads the single-row inbound_poll_status table.
// HMAC contract: canonical payload is `GET ${path}?${query}` (no body, no required query).
app.get('/api/inbound-health', async (req, res) => {
  try {
    const queryString = req.url.includes('?') ? req.url.substring(req.url.indexOf('?') + 1) : '';
    const canonical = `GET ${req.path}?${queryString}`;
    const verify = _verifyInboundSignature(
      process.env.INBOUND_WEBHOOK_SECRET,
      req.headers['x-inbound-timestamp'],
      req.headers['x-inbound-signature'],
      canonical
    );
    if (!verify.ok) {
      console.error('[InboundHealth] auth failure:', verify.reason);
      return res.status(401).json({ error: 'unauthorized' });
    }
    const status = await pool.query(`SELECT * FROM inbound_poll_status WHERE id = 1`);
    const inbox = await pool.query(`SELECT COUNT(*)::int AS pending_count FROM inbound_messages WHERE classification_status = 'pending'`);
    res.json({
      ...(status.rows[0] || {}),
      pending_inbound_messages: inbox.rows[0]?.pending_count || 0,
      now: new Date().toISOString()
    });
  } catch (error) {
    console.error('[InboundHealth] error:', error);
    res.status(500).json({ error: 'health check failed' });
  }
});

// Unsubscribe page (GET)
// Email-keyed unsubscribe (UX audit 2026-07-02): about ten member-digest and
// nurture templates linked a frontend /unsubscribe page that never existed.
// (Described indirectly here: the smoke script greps this file for the literal
// frontend-URL link pattern, and a comment must not register as a dead link.) A dead unsubscribe link is a CASL problem, not a UX nit. This route
// is email-keyed because those templates have no outreach token in scope; the
// token route below stays canonical for tokened outreach sends.
app.get('/api/unsubscribe', async (req, res) => {
  try {
    const email = (req.query.email || '').toString().trim().toLowerCase();
    if (!email || !email.includes('@')) return res.status(400).send('Missing email address.');
    await pool.query(
      `INSERT INTO outreach_unsubscribes (email, unsubscribed_at)
       VALUES ($1, NOW())
       ON CONFLICT (email) DO NOTHING`,
      [email]
    );
    res.send(`<html><body style="font-family:Arial,sans-serif;max-width:480px;margin:80px auto;text-align:center;">
      <h2 style="color:#1e3a8a;">You're unsubscribed</h2>
      <p style="color:#333;">${email} will no longer receive emails from CanadaAccountants.app.</p>
      <p style="color:#888;font-size:13px;">Unsubscribed in error? Contact <a href="mailto:support@canadaaccountants.app">support@canadaaccountants.app</a>.</p>
    </body></html>`);
  } catch (err) {
    console.error('[unsubscribe-email] error:', err.message);
    res.status(500).send('Something went wrong. Email support@canadaaccountants.app and we will remove you immediately.');
  }
});

app.get('/api/unsubscribe/:token', async (req, res) => {
  try {
    const info = await outreachEngine.getUnsubscribeInfo(req.params.token);
    const email = info ? info.email : '';
    res.send(`
      <!DOCTYPE html>
      <html><head><title>Unsubscribe - CanadaAccountants</title>
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <style>body{font-family:Arial,sans-serif;max-width:500px;margin:60px auto;padding:20px;text-align:center;color:#333;}
      h2{color:#1e293b;}
      button{background:#dc2626;color:#fff;border:none;padding:12px 24px;border-radius:8px;font-size:16px;cursor:pointer;margin-top:16px;}
      button:hover{background:#b91c1c;}
      .muted{color:#999;font-size:13px;margin-top:20px;}
      </style></head>
      <body>
        <h2>Unsubscribe</h2>
        <p>We're sorry to see you go${info ? `, ${info.name || ''}` : ''}.</p>
        <p>Click below to unsubscribe <strong>${email || 'your email'}</strong> from future CanadaAccountants outreach emails.</p>
        <form method="POST" action="/api/unsubscribe/${req.params.token}">
          <button type="submit">Unsubscribe Me</button>
        </form>
        <p class="muted">You will no longer receive marketing emails from CanadaAccountants.</p>
      </body></html>
    `);
  } catch (error) {
    res.status(500).send('An error occurred. Please try again later.');
  }
});

// Process unsubscribe (POST)
app.get('/api/admin/magic-link/:userId', async (req, res) => {
  try {
    const user = await pool.query('SELECT id, email, user_type FROM users WHERE id = $1', [req.params.userId]);
    if (user.rows.length === 0) return res.status(404).json({ error: 'User not found' });
    const u = user.rows[0];
    const token = jwt.sign({ userId: u.id, email: u.email, userType: u.user_type || 'CPA' }, JWT_SECRET, { expiresIn: '30d' });
    const magicLink = `${FRONTEND_URL}/admin?token=${token}`;
    res.json({ userId: u.id, email: u.email, magicLink });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/admin/claimed-cpas', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT id, full_name, firm_name, claim_status, claimed_by, founding_member
      FROM scraped_cpas
      WHERE claim_status IS NOT NULL AND claim_status != 'unclaimed'
    `);
    res.json({ count: result.rows.length, rows: result.rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Backfill: set outreach_emails.status='unsubscribed' for all emails in outreach_unsubscribes
app.post('/api/admin/backfill-unsub-status', async (req, res) => {
  try {
    const dryRun = req.query.execute !== 'true';
    const count = await pool.query(`
      SELECT COUNT(*) AS count FROM outreach_emails oe
      JOIN outreach_unsubscribes ou ON LOWER(ou.email) = LOWER(oe.recipient_email)
      WHERE oe.status != 'unsubscribed'
    `);
    if (dryRun) {
      return res.json({ mode: 'DRY RUN', rows_to_update: parseInt(count.rows[0].count) });
    }
    const result = await pool.query(`
      UPDATE outreach_emails SET status = 'unsubscribed', updated_at = NOW()
      WHERE id IN (
        SELECT oe.id FROM outreach_emails oe
        JOIN outreach_unsubscribes ou ON LOWER(ou.email) = LOWER(oe.recipient_email)
        WHERE oe.status != 'unsubscribed'
      )
    `);
    res.json({ mode: 'EXECUTED', rows_updated: result.rowCount });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/unsubscribe/:token', express.urlencoded({ extended: true }), async (req, res) => {
  try {
    const success = await outreachEngine.processUnsubscribe(req.params.token, req.body.reason || 'user_request');
    if (success) {
      res.send(`
        <!DOCTYPE html>
        <html><head><title>Unsubscribed - CanadaAccountants</title>
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <style>body{font-family:Arial,sans-serif;max-width:500px;margin:60px auto;padding:20px;text-align:center;color:#333;}
        h2{color:#16a34a;}</style></head>
        <body>
          <h2>You've been unsubscribed</h2>
          <p>You won't receive any more marketing emails from CanadaAccountants.</p>
          <p>If this was a mistake, you can contact us at <strong>arthur@negotiateandwin.com</strong>.</p>
        </body></html>
      `);
    } else {
      res.status(400).send('Invalid or expired unsubscribe link.');
    }
  } catch (error) {
    res.status(500).send('An error occurred. Please try again later.');
  }
});

// v2 supply-side stateless HMAC unsubscribe (Section 4.9, RFC-8058-compatible).
// GET shows confirmation page with one-click form to avoid Microsoft Defender
// pre-fetch unsubscribing the recipient. POST writes to outreach_unsubscribes.
const unsubscribeTokenV2 = require('./services/unsubscribe-token');
app.get('/api/u/:e/:s', (req, res) => {
  const email = unsubscribeTokenV2.verify(req.params.e, req.params.s);
  if (!email) return res.status(400).send('Invalid or expired unsubscribe link.');
  res.send(`
    <!DOCTYPE html>
    <html><head><title>Unsubscribe - CanadaAccountants</title>
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <style>body{font-family:Arial,sans-serif;max-width:500px;margin:60px auto;padding:20px;text-align:center;color:#333;}
    h2{color:#1e293b;}
    button{background:#dc2626;color:#fff;border:none;padding:12px 24px;border-radius:8px;font-size:16px;cursor:pointer;margin-top:16px;}
    button:hover{background:#b91c1c;}
    .muted{color:#999;font-size:13px;margin-top:20px;}
    </style></head>
    <body>
      <h2>Unsubscribe</h2>
      <p>Click below to unsubscribe <strong>${email}</strong> from future CanadaAccountants outreach emails.</p>
      <form method="POST" action="/api/u/${req.params.e}/${req.params.s}">
        <button type="submit">Unsubscribe Me</button>
      </form>
      <p class="muted">You will no longer receive marketing emails from CanadaAccountants.</p>
    </body></html>
  `);
});
app.post('/api/u/:e/:s', express.urlencoded({ extended: true }), async (req, res) => {
  const email = unsubscribeTokenV2.verify(req.params.e, req.params.s);
  if (!email) return res.status(400).send('Invalid or expired unsubscribe link.');
  try {
    await pool.query(
      `INSERT INTO outreach_unsubscribes (email, unsubscribed_at)
       VALUES ($1, NOW())
       ON CONFLICT (email) DO NOTHING`,
      [email]
    );
  } catch (err) {
    console.error('[v2-unsub] insert failed:', err.message);
    return res.status(500).send('An error occurred. Please try again later.');
  }
  res.send(`
    <!DOCTYPE html>
    <html><head><title>Unsubscribed - CanadaAccountants</title>
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <style>body{font-family:Arial,sans-serif;max-width:500px;margin:60px auto;padding:20px;text-align:center;color:#333;}
    h2{color:#16a34a;}</style></head>
    <body>
      <h2>You've been unsubscribed</h2>
      <p>You won't receive any more marketing emails from CanadaAccountants.</p>
      <p>If this was a mistake, contact <strong>arthur@negotiateandwin.com</strong>.</p>
    </body></html>
  `);
});

// =====================================================
// CONTACT FORM ENDPOINT
// =====================================================
let _contactSubmissionsTableReady = false;
async function ensureContactSubmissionsTable() {
  if (_contactSubmissionsTableReady) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS contact_submissions (
      id SERIAL PRIMARY KEY,
      name VARCHAR(255) NOT NULL,
      email VARCHAR(255) NOT NULL,
      phone VARCHAR(50),
      company VARCHAR(255),
      subject VARCHAR(500),
      message TEXT NOT NULL,
      source_page VARCHAR(255),
      platform VARCHAR(20),
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
  _contactSubmissionsTableReady = true;
}

app.post('/api/contact', async (req, res) => {
  try {
    const { name, email, phone, company, subject, message, source_page } = req.body;

    if (!name || !email || !message) {
      return res.status(400).json({ error: 'Name, email, and message are required' });
    }

    console.log(`📧 Contact form submission from ${name} (${email})`);

    // Store submission in database
    await ensureContactSubmissionsTable();
    await pool.query(
      `INSERT INTO contact_submissions (name, email, phone, company, subject, message, source_page, platform)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [name, email, phone || null, company || null, subject || null, message, source_page || req.headers.referer || null, 'accountants']
    );

    // Send emails (async, non-blocking)
    sendContactFormEmail({ name, email, phone, company, subject, message }).catch(err => {
      console.error('Contact email error (non-fatal):', err.message);
    });

    res.json({
      success: true,
      message: 'Your message has been received. We will get back to you within 1 business day.',
    });
  } catch (error) {
    console.error('❌ Contact form error:', error);
    res.status(500).json({ error: 'Failed to process contact form', details: error.message });
  }
});

// CPA Application form (join-as-cpa.html)
// Bootstrap the table on first call. Idempotent.
let _cpaApplicationsTableReady = false;
async function ensureCpaApplicationsTable() {
  if (_cpaApplicationsTableReady) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS cpa_applications (
      id SERIAL PRIMARY KEY,
      full_name VARCHAR(200) NOT NULL,
      email VARCHAR(255) NOT NULL,
      phone VARCHAR(50),
      firm_name VARCHAR(255),
      cpa_number VARCHAR(100),
      province VARCHAR(5),
      designation VARCHAR(50),
      experience VARCHAR(20),
      specializations TEXT[],
      client_size VARCHAR(100),
      referral_source VARCHAR(50),
      pricing_tier VARCHAR(50),
      message TEXT,
      ref_token VARCHAR(255),
      status VARCHAR(20) DEFAULT 'pending',
      submitted_at TIMESTAMPTZ DEFAULT NOW(),
      reviewed_at TIMESTAMPTZ,
      reviewed_by INTEGER,
      notes TEXT
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_cpa_apps_email ON cpa_applications (email)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_cpa_apps_status ON cpa_applications (status)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_cpa_apps_submitted ON cpa_applications (submitted_at DESC)`);
  _cpaApplicationsTableReady = true;
}

// Helper: build redirect URLs for 3-tier approval email (no pre-generated Stripe sessions).
// Links point to GET /api/checkout/:tier which creates a fresh Stripe session on click.
function buildApprovalTierUrls(appId, email, fullName) {
  const tiers = [
    { key: 'associate', label: 'Associate' },
    { key: 'professional', label: 'Professional' },
    { key: 'enterprise', label: 'Enterprise' },
  ];
  const urls = {};
  for (const tier of tiers) {
    urls[tier.key] = `${BACKEND_URL}/api/checkout/${tier.key}?email=${encodeURIComponent(email)}&name=${encodeURIComponent(fullName)}&app=${appId}`;
  }
  return urls;
}

// Helper: send 3-tier approval email
function sendApprovalEmail({ email, fullName, appId, sessions }) {
  const firstName = fullName.split(' ')[0] || 'there';
  sendEmail({
    to: email,
    subject: 'Application Approved — Welcome to CanadaAccountants.app!',
    html: `
      <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:0;">
        <div style="background:linear-gradient(135deg,#2563eb,#1e3a8a);padding:32px 24px;text-align:center;border-radius:8px 8px 0 0;">
          <h1 style="color:#ffffff;margin:0;font-size:24px;">Application Approved</h1>
          <p style="color:#e0e7ff;margin:8px 0 0;font-size:14px;">AI-Powered CPA-Client Matching</p>
        </div>
        <div style="padding:32px 24px;background:#ffffff;">
          <p style="color:#1a1a1a;font-size:16px;">Hi ${firstName},</p>
          <p style="color:#333;font-size:15px;">Great news! Your CPA credentials have been cross-checked against provincial CPA registry records and your application to <strong>CanadaAccountants.app</strong> has been <span style="color:#059669;font-weight:bold;">approved</span>.</p>
          <p style="color:#333;font-size:15px;">Choose your membership tier to activate your profile and start receiving client referrals:</p>

          <table width="100%" cellpadding="0" cellspacing="0" style="margin:24px 0;">
            <tr>
              <td style="padding:8px;" width="33%" align="center">
                <div style="border:2px solid #e2e8f0;border-radius:8px;padding:16px 8px;text-align:center;">
                  <p style="font-weight:bold;color:#1e3a8a;margin:0 0 4px;">Associate</p>
                  <p style="font-size:24px;font-weight:bold;color:#1a1a1a;margin:0;">$199</p>
                  <p style="font-size:12px;color:#666;margin:4px 0 12px;">/month</p>
                  <a href="${sessions.associate}" style="display:inline-block;padding:10px 20px;background:#2563eb;color:#ffffff;text-decoration:none;border-radius:6px;font-size:14px;font-weight:600;">Select</a>
                </div>
              </td>
              <td style="padding:8px;" width="33%" align="center">
                <div style="border:2px solid #2563eb;border-radius:8px;padding:16px 8px;text-align:center;background:#f0f5ff;">
                  <p style="font-weight:bold;color:#2563eb;margin:0 0 4px;">Professional</p>
                  <p style="font-size:24px;font-weight:bold;color:#1a1a1a;margin:0;">$299</p>
                  <p style="font-size:12px;color:#666;margin:4px 0 12px;">/month</p>
                  <a href="${sessions.professional}" style="display:inline-block;padding:10px 20px;background:linear-gradient(135deg,#2563eb,#1e3a8a);color:#ffffff;text-decoration:none;border-radius:6px;font-size:14px;font-weight:600;">Select Plan</a>
                </div>
              </td>
              <td style="padding:8px;" width="33%" align="center">
                <div style="border:2px solid #e2e8f0;border-radius:8px;padding:16px 8px;text-align:center;">
                  <p style="font-weight:bold;color:#1e3a8a;margin:0 0 4px;">Enterprise</p>
                  <p style="font-size:24px;font-weight:bold;color:#1a1a1a;margin:0;">$599</p>
                  <p style="font-size:12px;color:#666;margin:4px 0 12px;">/month</p>
                  <a href="${sessions.enterprise}" style="display:inline-block;padding:10px 20px;background:#2563eb;color:#ffffff;text-decoration:none;border-radius:6px;font-size:14px;font-weight:600;">Select</a>
                </div>
              </td>
            </tr>
          </table>

          <p style="color:#666;font-size:13px;text-align:center;">All plans include AI-powered client matching and a registry-checked profile listing.</p>
        </div>
        <div style="padding:16px 24px;background:#f8fafc;border-radius:0 0 8px 8px;text-align:center;">
          <p style="color:#999;font-size:11px;margin:0;">Application ID: #${appId} | Questions? Contact <a href="mailto:support@canadaaccountants.app" style="color:#2563eb;">support@canadaaccountants.app</a></p>
        </div>
      </div>
    `,
  }).catch(err => console.error('Approval email error (non-fatal):', err.message));
}

app.post('/api/cpa-application', async (req, res) => {
  try {
    await ensureCpaApplicationsTable();

    const {
      fullName, email, phone, firmName, cpaNumber, province, designation,
      experience, specializations, clientSize, referralSource, pricingTier, message, ref
    } = req.body;

    // Required field validation
    if (!fullName || !email || !phone || !firmName || !cpaNumber || !province || !designation || !experience || !pricingTier) {
      return res.status(400).json({ error: 'Missing required fields' });
    }
    if (!Array.isArray(specializations) || specializations.length === 0) {
      return res.status(400).json({ error: 'At least one specialization is required' });
    }

    console.log(`CPA application from ${fullName} (${email}) -- ${firmName}, ${province}`);

    const insert = await pool.query(
      `INSERT INTO cpa_applications
       (full_name, email, phone, firm_name, cpa_number, province, designation, experience, specializations, client_size, referral_source, pricing_tier, message, ref_token)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
       RETURNING id, submitted_at`,
      [fullName, email, phone, firmName, cpaNumber, province, designation, experience, specializations, clientSize || null, referralSource || null, pricingTier, message || null, ref || null]
    );

    const appId = insert.rows[0].id;
    const adminEmail = process.env.ADMIN_EMAIL || 'arthur@negotiateandwin.com';

    // --- Auto-verification: cross-reference against scraped_cpas ---
    const [firstName, ...lastParts] = fullName.split(' ');
    const lastName = lastParts.join(' ');
    let verified = false;
    let matchScore = 0;
    let matchedCpa = null;

    if (lastName) {
      try {
        const matchResult = await pool.query(
          `SELECT first_name, last_name, full_name, province, city, firm_name, designation
           FROM scraped_cpas
           WHERE LOWER(TRIM(last_name)) = LOWER(TRIM($1))
             AND LOWER(TRIM(province)) = LOWER(TRIM($2))
           LIMIT 50`,
          [lastName, province]
        );

        for (const row of matchResult.rows) {
          let score = 0;
          // +2 for first name match
          if (row.first_name && firstName && row.first_name.toLowerCase().trim() === firstName.toLowerCase().trim()) {
            score += 2;
          }
          // +1 for city match (if applicant provided firmName containing city info, or direct city match)
          if (row.city && firmName && row.city.toLowerCase().trim().length > 0) {
            // City is not submitted directly; skip unless we can infer from firm
          }
          // +1 for firm match
          if (row.firm_name && firmName && row.firm_name.toLowerCase().trim().includes(firmName.toLowerCase().trim().substring(0, 10))) {
            score += 1;
          }
          if (firmName && row.firm_name && firmName.toLowerCase().trim().includes(row.firm_name.toLowerCase().trim().substring(0, 10))) {
            score += 1;
          }

          if (score >= 2 && score > matchScore) {
            matchScore = score;
            matchedCpa = row;
          }
        }

        if (matchScore >= 2) {
          verified = true;
        }
      } catch (matchErr) {
        console.error('Auto-verification lookup failed (non-fatal):', matchErr.message);
      }
    }

    if (verified) {
      // --- AUTO-APPROVED: update status, create Stripe sessions, send approval email ---
      console.log(`AUTO-APPROVED application #${appId} for ${fullName} (score: ${matchScore}, matched: ${matchedCpa?.full_name || matchedCpa?.first_name + ' ' + matchedCpa?.last_name})`);

      await pool.query(
        `UPDATE cpa_applications SET status = 'approved', reviewed_at = NOW(), notes = $1 WHERE id = $2`,
        [`Auto-approved: score ${matchScore}, matched ${matchedCpa?.full_name || (matchedCpa?.first_name + ' ' + matchedCpa?.last_name)}`, appId]
      );

      const sessions = buildApprovalTierUrls(appId, email, fullName);
      sendApprovalEmail({ email, fullName, appId, sessions });

      // Admin notification: auto-approved
      sendEmail({
        to: adminEmail,
        subject: `AUTO-APPROVED CPA Application: ${fullName} (${firmName})`,
        html: `
          <h2 style="color:#059669;">Auto-Approved CPA Application</h2>
          <p><strong>Application ID:</strong> #${appId}</p>
          <p><strong>Match score:</strong> ${matchScore}</p>
          <p><strong>Matched record:</strong> ${matchedCpa?.full_name || (matchedCpa?.first_name + ' ' + matchedCpa?.last_name)}, ${matchedCpa?.province}</p>
          <table style="width:100%;border-collapse:collapse;margin:16px 0;">
            <tr><td style="padding:8px;border:1px solid #e2e8f0;font-weight:bold;background:#f8fafc;">Name</td><td style="padding:8px;border:1px solid #e2e8f0;">${fullName}</td></tr>
            <tr><td style="padding:8px;border:1px solid #e2e8f0;font-weight:bold;background:#f8fafc;">Email</td><td style="padding:8px;border:1px solid #e2e8f0;"><a href="mailto:${email}">${email}</a></td></tr>
            <tr><td style="padding:8px;border:1px solid #e2e8f0;font-weight:bold;background:#f8fafc;">Firm</td><td style="padding:8px;border:1px solid #e2e8f0;">${firmName}</td></tr>
            <tr><td style="padding:8px;border:1px solid #e2e8f0;font-weight:bold;background:#f8fafc;">CPA Number</td><td style="padding:8px;border:1px solid #e2e8f0;">${cpaNumber}</td></tr>
            <tr><td style="padding:8px;border:1px solid #e2e8f0;font-weight:bold;background:#f8fafc;">Province</td><td style="padding:8px;border:1px solid #e2e8f0;">${province}</td></tr>
            <tr><td style="padding:8px;border:1px solid #e2e8f0;font-weight:bold;background:#f8fafc;">Designation</td><td style="padding:8px;border:1px solid #e2e8f0;">${designation}</td></tr>
            <tr><td style="padding:8px;border:1px solid #e2e8f0;font-weight:bold;background:#f8fafc;">Pricing Tier</td><td style="padding:8px;border:1px solid #e2e8f0;">${pricingTier}</td></tr>
          </table>
          <p style="color:#059669;font-weight:bold;">Applicant has been sent the 3-tier payment email.</p>
        `,
      }).catch(err => console.error('Admin auto-approve email error (non-fatal):', err.message));

    } else {
      // Not auto-verified: accept immediately, send checkout links.
      // Verification happens async (admin review gives verified badge later).
      console.log(`ACCEPTED (not auto-verified) application #${appId} for ${fullName} (score: ${matchScore})`);

      await pool.query(
        `UPDATE cpa_applications SET status = 'approved', reviewed_at = NOW(), notes = $1 WHERE id = $2`,
        [`Accepted immediately (not auto-verified): score ${matchScore}`, appId]
      );

      const sessionsForEmail = buildApprovalTierUrls(appId, email, fullName);
      sendApprovalEmail({ email, fullName, appId, sessions: sessionsForEmail });

      // Admin notification (informational, not a manual review request)
      const specsHtml = specializations.map(s => `<li>${s}</li>`).join('');
      sendEmail({
        to: adminEmail,
        subject: `NEW CPA APPLICATION: ${fullName} (${firmName}) -- accepted, awaiting payment`,
        html: `
          <h2 style="color:#2563eb;">New CPA Application (Accepted)</h2>
          <p>Applicant was not auto-verified against the scraped CPA directory (may be a new CPA not yet in our database). Application accepted immediately; checkout links sent. Verify credentials manually for verified badge.</p>
          <p><strong>Application ID:</strong> #${appId}</p>
          <p><strong>Match score:</strong> ${matchScore} (threshold: 2)</p>
          <table style="width:100%;border-collapse:collapse;margin:16px 0;">
            <tr><td style="padding:8px;border:1px solid #e2e8f0;font-weight:bold;background:#f8fafc;">Name</td><td style="padding:8px;border:1px solid #e2e8f0;">${fullName}</td></tr>
            <tr><td style="padding:8px;border:1px solid #e2e8f0;font-weight:bold;background:#f8fafc;">Email</td><td style="padding:8px;border:1px solid #e2e8f0;"><a href="mailto:${email}">${email}</a></td></tr>
            <tr><td style="padding:8px;border:1px solid #e2e8f0;font-weight:bold;background:#f8fafc;">Phone</td><td style="padding:8px;border:1px solid #e2e8f0;"><a href="tel:${phone}">${phone}</a></td></tr>
            <tr><td style="padding:8px;border:1px solid #e2e8f0;font-weight:bold;background:#f8fafc;">Firm</td><td style="padding:8px;border:1px solid #e2e8f0;">${firmName}</td></tr>
            <tr><td style="padding:8px;border:1px solid #e2e8f0;font-weight:bold;background:#f8fafc;">CPA Number</td><td style="padding:8px;border:1px solid #e2e8f0;">${cpaNumber}</td></tr>
            <tr><td style="padding:8px;border:1px solid #e2e8f0;font-weight:bold;background:#f8fafc;">Province</td><td style="padding:8px;border:1px solid #e2e8f0;">${province}</td></tr>
            <tr><td style="padding:8px;border:1px solid #e2e8f0;font-weight:bold;background:#f8fafc;">Designation</td><td style="padding:8px;border:1px solid #e2e8f0;">${designation}</td></tr>
            <tr><td style="padding:8px;border:1px solid #e2e8f0;font-weight:bold;background:#f8fafc;">Experience</td><td style="padding:8px;border:1px solid #e2e8f0;">${experience}</td></tr>
            <tr><td style="padding:8px;border:1px solid #e2e8f0;font-weight:bold;background:#f8fafc;">Client Size</td><td style="padding:8px;border:1px solid #e2e8f0;">${clientSize || 'Not specified'}</td></tr>
            <tr><td style="padding:8px;border:1px solid #e2e8f0;font-weight:bold;background:#f8fafc;">Referral Source</td><td style="padding:8px;border:1px solid #e2e8f0;">${referralSource || 'Not specified'}</td></tr>
            <tr><td style="padding:8px;border:1px solid #e2e8f0;font-weight:bold;background:#f8fafc;">Pricing Tier</td><td style="padding:8px;border:1px solid #e2e8f0;">${pricingTier}</td></tr>
          </table>
          <h3>Specializations</h3>
          <ul>${specsHtml}</ul>
          ${message ? `<h3>Message</h3><p style="background:#f8fafc;padding:12px;border-left:4px solid #2563eb;">${message.replace(/</g, '&lt;')}</p>` : ''}
          ${ref ? `<p style="color:#666;font-size:13px;">Ref token: <code>${ref}</code></p>` : ''}
          <p style="color:#2563eb;font-weight:bold;">Payment links have been sent. Awaiting tier selection.</p>
        `,
      }).catch(err => console.error('CPA application admin email error (non-fatal):', err.message));
    }

    // Always return checkoutUrl so frontend can redirect to Stripe immediately
    const tierUrlMap = buildApprovalTierUrls(appId, email, fullName);
    const selectedCheckoutUrl = tierUrlMap[pricingTier] || tierUrlMap['professional'];

    res.json({
      success: true,
      applicationId: appId,
      verified,
      checkoutUrl: selectedCheckoutUrl,
      message: 'Your application has been accepted! Redirecting to payment...',
    });
  } catch (error) {
    console.error('CPA application error:', error);
    res.status(500).json({ error: 'Failed to process application', details: error.message });
  }
});

// Manual approval endpoint (no auth, admin use only)
// Admin: manually create profile from application (for already-paid applicants)
app.post('/api/admin/applications/:id/create-profile', async (req, res) => {
  try {
    const appResult = await pool.query('SELECT * FROM cpa_applications WHERE id = $1', [req.params.id]);
    if (appResult.rows.length === 0) return res.status(404).json({ error: 'Application not found' });
    const a = appResult.rows[0];
    const nameParts = (a.full_name || '').split(' ');
    const firstName = nameParts[0] || '';
    const lastName = nameParts.slice(1).join(' ') || '';

    const passwordHash = await bcrypt.hash(require('crypto').randomBytes(32).toString('hex'), 10);
    // Select-then-write on both tables: production users has no UNIQUE(email)
    // ("no unique or exclusion constraint matching the ON CONFLICT specification",
    // found live 2026-07-02), and this path must not bet on cpa_profiles having one.
    const existingUser = await pool.query('SELECT id FROM users WHERE email = $1', [a.email]);
    const memberUserId = existingUser.rows.length
      ? existingUser.rows[0].id
      : (await pool.query(
          `INSERT INTO users (email, password_hash, user_type) VALUES ($1, $2, 'CPA') RETURNING id`,
          [a.email, passwordHash]
        )).rows[0].id;

    const existingProfile = await pool.query('SELECT id FROM cpa_profiles WHERE email = $1', [a.email]);
    let profile;
    if (existingProfile.rows.length) {
      profile = await pool.query(
        `UPDATE cpa_profiles SET subscription_tier = $1, subscription_status = 'active',
           profile_status = 'active', is_active = true, verification_status = CASE WHEN cpa_profiles.verification_status = 'verified' THEN 'verified' ELSE 'registry_checked' END, updated_date = NOW()
         WHERE id = $2 RETURNING id`,
        [req.body.tier || 'professional', existingProfile.rows[0].id]
      );
    } else {
      profile = await pool.query(
        `INSERT INTO cpa_profiles (cpa_id, user_id, first_name, last_name, email, firm_name, province,
          specializations, subscription_tier, subscription_status, profile_status, is_active, verification_status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'active', 'active', true, 'registry_checked')
         RETURNING id`,
        [`app_${req.params.id}_${Date.now()}`, memberUserId, firstName, lastName, a.email, a.firm_name || '',
         a.province || '',
         JSON.stringify(a.specializations || []),
         req.body.tier || 'professional']
      );
    }

    // Member-facing activation + password setup. This path previously emailed
    // ONLY the admin; the member never received credentials or any way in.
    try {
      const setupUrl = await issuePasswordSetupUrl(memberUserId);
      await sendEmail({
        to: a.email,
        subject: 'Welcome to CanadaAccountants.app -- Your Profile is Active!',
        html: `
          <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;">
            <p style="color:#1a1a1a;font-size:16px;">Hi ${(a.full_name || '').split(' ')[0] || 'there'},</p>
            <p style="color:#333;font-size:15px;">Your application is approved and your registry-checked CPA profile is now live on CanadaAccountants.app.</p>
            <p style="color:#333;font-size:15px;">One step left: set your password so you can access your member dashboard any time.</p>
            <div style="text-align:center;margin:24px 0;">
              <a href="${setupUrl}" style="display:inline-block;padding:12px 32px;background:linear-gradient(135deg,#2563eb,#1e3a8a);color:#ffffff;text-decoration:none;border-radius:6px;font-size:16px;font-weight:600;">Set Your Password &amp; Open Your Dashboard</a>
            </div>
            <p style="color:#666;font-size:13px;">The link is valid for 72 hours. After that, use "Forgot Password" on the <a href="${FRONTEND_URL}/cpa-login" style="color:#2563eb;">login page</a> with this email address.</p>
          </div>
        `,
      });
    } catch (setupErr) {
      console.error('[create-profile] member activation email error:', setupErr.message);
    }

    res.json({ success: true, profileId: profile.rows[0].id, email: a.email, name: a.full_name });
  } catch (error) {
    console.error('[Admin] Create profile error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/admin/applications/:id/approve', async (req, res) => {
  try {
    const { id } = req.params;

    const appResult = await pool.query(
      `SELECT id, full_name, email, firm_name, cpa_number, province, designation, pricing_tier, status
       FROM cpa_applications WHERE id = $1`,
      [id]
    );

    if (appResult.rows.length === 0) {
      return res.status(404).json({ error: 'Application not found' });
    }

    const app = appResult.rows[0];

    if (app.status === 'approved') {
      return res.status(400).json({ error: 'Application already approved' });
    }

    await pool.query(
      `UPDATE cpa_applications SET status = 'approved', reviewed_at = NOW(), notes = 'Manually approved via admin endpoint' WHERE id = $1`,
      [id]
    );

    const sessions = buildApprovalTierUrls(app.id, app.email, app.full_name);
    sendApprovalEmail({ email: app.email, fullName: app.full_name, appId: app.id, sessions });

    const adminEmail = process.env.ADMIN_EMAIL || 'arthur@negotiateandwin.com';
    sendEmail({
      to: adminEmail,
      subject: `MANUALLY APPROVED: CPA Application #${app.id} -- ${app.full_name}`,
      html: `
        <h2 style="color:#059669;">Application Manually Approved</h2>
        <p><strong>${app.full_name}</strong> (${app.email}) has been approved and sent the 3-tier payment email.</p>
        <p>Application ID: #${app.id}</p>
      `,
    }).catch(err => console.error('Manual approval admin email error (non-fatal):', err.message));

    console.log(`MANUALLY APPROVED application #${app.id} for ${app.full_name}`);

    res.json({
      success: true,
      applicationId: app.id,
      fullName: app.full_name,
      email: app.email,
      message: 'Application approved. Payment email sent to applicant.',
    });
  } catch (error) {
    console.error('Manual approval error:', error);
    res.status(500).json({ error: 'Failed to approve application', details: error.message });
  }
});

// Create a new campaign (no auth — admin use only)
app.post('/api/admin/outreach/create-campaign', async (req, res) => {
  try {
    const { name, type, subject_template, body_template, daily_limit = 300, total_limit, subject_variants, follow_up_subjects } = req.body;
    if (!name || !type || !subject_template || !body_template) {
      return res.status(400).json({ error: 'name, type, subject_template, and body_template required' });
    }
    const result = await pool.query(
      `INSERT INTO outreach_campaigns (name, type, subject_template, body_template, daily_limit, total_limit, status, max_sequence, follow_up_delay_days, subject_variants, follow_up_subjects)
       VALUES ($1, $2, $3, $4, $5, $6, 'active', 3, 5, $7, $8) RETURNING id`,
      [name, type, subject_template, body_template, daily_limit, total_limit || null,
       subject_variants ? JSON.stringify(subject_variants) : null,
       follow_up_subjects ? JSON.stringify(follow_up_subjects) : null]
    );
    res.json({ success: true, campaignId: result.rows[0].id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// C9 successor to C8 Tax Season — Q3 Pipeline Campaign
// Seeds paused; user activates manually around April 29 after C8 completes.
// Idempotent: returns existing campaign ID if already created.
app.post('/api/admin/create-c9-campaign', async (req, res) => {
  try {
    const CAMPAIGN_NAME = 'Q3 Pipeline CPA Campaign';

    const existing = await pool.query(
      'SELECT id, name, status, daily_limit, total_limit, send_type FROM outreach_campaigns WHERE name = $1',
      [CAMPAIGN_NAME]
    );
    if (existing.rows.length > 0) {
      return res.json({
        success: true,
        already_exists: true,
        campaignId: existing.rows[0].id,
        campaign: existing.rows[0],
      });
    }

    const subjectTemplate = '{{first_name}}, tax season is over — what comes next?';
    const subjectVariants = [
      'Q3 client pipeline starts now, {{first_name}}',
      '{{first_name}}, the smart CPAs are building Q3 pipeline this week',
      'While other CPAs are decompressing, {{first_name}}...'
    ];

    const bodyTemplate = '<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head><body style="margin:0;padding:0;background-color:#f4f4f7;font-family:Arial,sans-serif;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f4f4f7;"><tr><td align="center" style="padding:32px 16px;"><table role="presentation" width="600" cellpadding="0" cellspacing="0" style="background-color:#ffffff;border-radius:8px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,0.06);"><tr><td style="background:linear-gradient(135deg,#2563eb 0%,#1e3a8a 100%);padding:28px 40px;text-align:center;"><h1 style="margin:0;color:#ffffff;font-size:22px;font-weight:700;">CanadaAccountants</h1><p style="margin:6px 0 0;color:rgba(255,255,255,0.85);font-size:13px;">AI-Powered CPA-Client Matching</p></td></tr><tr><td style="padding:36px 40px;"><p style="margin:0 0 18px;color:#1a1a1a;font-size:15px;line-height:1.7;">Hi {{first_name}},</p><p style="margin:0 0 18px;color:#333;font-size:15px;line-height:1.7;">Tax season is done. Now\'s the window when smart CPAs build their pipeline for Q3 and year-end.</p><p style="margin:0 0 18px;color:#333;font-size:15px;line-height:1.7;">Most CPAs in {{province}} are decompressing this week — understandable after the April 30 crunch. But the firms that win the back half of 2026 are the ones positioning right now, while everyone else is offline.</p><p style="margin:0 0 18px;color:#333;font-size:15px;line-height:1.7;">Businesses in {{city}} are already searching CanadaAccountants for CPAs to handle:</p><ul style="margin:0 0 18px;padding-left:22px;color:#333;font-size:15px;line-height:1.8;"><li>Corporate year-end planning</li><li>Advisory work</li><li>Audit prep</li><li>Bookkeeping cleanup</li></ul><p style="margin:0 0 24px;color:#333;font-size:15px;line-height:1.7;">Claim your profile and appear in {{city}} search results before businesses lock in their Q3 partnerships.</p><table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 28px;"><tr><td style="background:linear-gradient(135deg,#2563eb,#1e3a8a);border-radius:6px;padding:14px 36px;"><a href="https://canadaaccountants.app/claim-profile" style="color:#fff;text-decoration:none;font-size:16px;font-weight:600;">See My Profile &rarr;</a></td></tr></table><p style="margin:0;color:#666;font-size:13px;line-height:1.6;">— The CanadaAccountants team</p></td></tr><tr><td style="padding:20px 40px;border-top:1px solid #eee;background:#fafafa;"><p style="margin:0;color:#999;font-size:11px;text-align:center;"><a href="{{unsubscribe_url}}" style="color:#999;text-decoration:underline;">Unsubscribe</a> &middot; &copy; 2026 CanadaAccountants.app</p></td></tr></table></td></tr></table></body></html>';

    const insert = await pool.query(
      `INSERT INTO outreach_campaigns
         (name, type, subject_template, body_template, subject_variants,
          daily_limit, total_limit, status, send_type, created_at)
       VALUES ($1, 'cpa', $2, $3, $4, 150, NULL, 'paused', 'cold', NOW())
       RETURNING id, name, status, daily_limit, total_limit, send_type`,
      [CAMPAIGN_NAME, subjectTemplate, bodyTemplate, JSON.stringify(subjectVariants)]
    );

    res.json({
      success: true,
      already_exists: false,
      campaignId: insert.rows[0].id,
      campaign: insert.rows[0],
      config_summary: {
        name: CAMPAIGN_NAME,
        type: 'cpa',
        send_type: 'cold',
        recipient_type: 'cpa',
        daily_limit: 150,
        total_limit: 'unlimited',
        status: 'paused',
        primary_subject: subjectTemplate,
        variant_count: subjectVariants.length,
        note: 'Paused — activate manually April 29-30 after C8 completes on April 28.',
      },
    });
  } catch (err) {
    console.error('[C9] create error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Re-engagement campaign: send apology to CPAs who clicked but hit 404
// Cleanup test conversion pollution. ?dry_run=true to preview, ?execute=true to commit.
app.post('/api/admin/cleanup-test-conversions', async (req, res) => {
  try {
    const dryRun = req.query.execute !== 'true';
    const targetIds = [22460, 5050]; // Parveen Bansal (admin click), Royal Auto Collision (orphan)

    const before = await pool.query(
      `SELECT id, recipient_email, recipient_name, campaign_id, converted, converted_at, converted_user_id
       FROM outreach_emails WHERE id = ANY($1::int[])`,
      [targetIds]
    );
    const c2Before = await pool.query(`SELECT id, name, total_converted FROM outreach_campaigns WHERE id = 2`);

    if (dryRun) {
      return res.json({
        mode: 'DRY RUN',
        will_update_outreach_emails: before.rows,
        will_change_campaign: c2Before.rows[0],
        proposed_changes: {
          outreach_emails: 'SET converted=false, converted_at=NULL, converted_user_id=NULL',
          outreach_campaigns_c2: `total_converted: ${c2Before.rows[0]?.total_converted} -> 0`,
        },
        execute_with: 'POST same URL with ?execute=true'
      });
    }

    // EXECUTE
    const updateRows = await pool.query(
      `UPDATE outreach_emails
       SET converted = false, converted_at = NULL, converted_user_id = NULL
       WHERE id = ANY($1::int[])
       RETURNING id, recipient_email`,
      [targetIds]
    );
    const updateCampaign = await pool.query(
      `UPDATE outreach_campaigns SET total_converted = 0, updated_at = NOW()
       WHERE id = 2 RETURNING id, name, total_converted`
    );

    res.json({
      mode: 'EXECUTED',
      updated_outreach_emails: updateRows.rows,
      updated_campaign: updateCampaign.rows[0],
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Investigate David Mark's conversion path
app.get('/api/admin/david-mark-debug', async (req, res) => {
  try {
    const oe = await pool.query(`SELECT * FROM outreach_emails WHERE id = 26403`);
    const user = await pool.query(`SELECT * FROM users WHERE id = 4`);
    const cpaProfile = await pool.query(`SELECT * FROM cpa_profiles WHERE user_id = 4 OR LOWER(email) = 'david.mark@workday.com' LIMIT 1`);
    const scrapedCpa = await pool.query(`SELECT id, full_name, first_name, last_name, COALESCE(enriched_email, email) as email, claim_status, claimed_by, firm_name, province, city FROM scraped_cpas WHERE LOWER(COALESCE(enriched_email, email)) = 'david.mark@workday.com'`);
    res.json({ outreach_email: oe.rows[0], user: user.rows[0], cpa_profile: cpaProfile.rows[0], scraped_cpa: scrapedCpa.rows[0] });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// C2 click recovery: send personalized apology + working link to the 174 SMEs
// who clicked the broken /matched link. Defaults to dry-run; pass ?execute=true
// to actually send. Sends are rate-limited (1 per 4 seconds).
app.post('/api/admin/c2-click-recovery', async (req, res) => {
  try {
    const dryRun = req.query.execute !== 'true';

    // Get all C2 clickers who never submitted a match request.
    // Click signal is clicked_at IS NOT NULL (status may stay at 'opened' or 'delivered').
    // NOT EXISTS used over NOT IN to be NULL-safe.
    const { rows: cohort } = await pool.query(`
      SELECT
        oe.id as outreach_id, oe.recipient_id, oe.recipient_email, oe.recipient_name,
        oe.clicked_at,
        ss.business_name, ss.contact_name, ss.contact_email,
        ss.province, ss.industry, ss.city
      FROM outreach_emails oe
      LEFT JOIN scraped_smes ss ON ss.id = oe.recipient_id
      WHERE oe.campaign_id = 2
        AND oe.clicked_at IS NOT NULL
        AND oe.recipient_email IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM client_profiles cp
          WHERE cp.contact_email IS NOT NULL
            AND LOWER(cp.contact_email) = LOWER(oe.recipient_email)
        )
        AND NOT EXISTS (
          SELECT 1 FROM client_search_requests csr
          WHERE csr.email IS NOT NULL
            AND LOWER(csr.email) = LOWER(oe.recipient_email)
        )
        AND NOT EXISTS (
          SELECT 1 FROM founder_outreach_log fo
          WHERE LOWER(fo.recipient_email) = LOWER(oe.recipient_email)
            AND fo.platform = 'c2_recovery'
        )
      ORDER BY oe.clicked_at DESC
    `);

    if (dryRun) {
      // Build URL preview for first 3
      const preview = cohort.slice(0, 5).map(r => {
        const prov = r.province || 'ON';
        const spec = (r.industry || 'tax').toLowerCase().replace(/[\s&,]+/g, '-');
        const url = `https://canadaaccountants.app/find-cpa.html?province=${encodeURIComponent(prov)}&specialty=${encodeURIComponent(spec)}`;
        const name = (r.contact_name || r.business_name || r.recipient_name || 'there').split(/[\s,]+/)[0];
        return { name, email: r.recipient_email, province: prov, industry: r.industry, prefilled_url: url };
      });
      return res.json({
        mode: 'DRY RUN',
        total_to_send: cohort.length,
        sample_first_5: preview,
        execute_with: 'POST same URL with ?execute=true'
      });
    }

    // EXECUTE: send with rate limiting
    const RESEND_KEY = process.env.RESEND_API_KEY;
    if (!RESEND_KEY) return res.status(500).json({ error: 'RESEND_API_KEY not configured' });
    const https = require('https');

    let sent = 0, failed = 0;
    const errors = [];

    // Respond immediately, send in background
    res.json({ mode: 'EXECUTING', total: cohort.length, status: 'Sending in background, check founder_outreach_log' });

    for (const r of cohort) {
      try {
        const prov = r.province || 'ON';
        const spec = (r.industry || 'tax').toLowerCase().replace(/[\s&,]+/g, '-');
        const url = `https://canadaaccountants.app/find-cpa.html?province=${encodeURIComponent(prov)}&specialty=${encodeURIComponent(spec)}`;
        const firstName = (r.contact_name || r.business_name || r.recipient_name || 'there').split(/[\s,]+/)[0];

        const html = `<div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;color:#222;line-height:1.65;font-size:15px;">
<p>Good Morning,</p>
<p>A few days ago you clicked through from our email looking for a CPA. The page you landed on was broken; it showed CPA listings but had no way to actually request a match.</p>
<p>That was our fault. We've fixed it.</p>
<p>Here's the working link with your search pre-filled:</p>
<p style="margin:24px 0;text-align:center;">
  <a href="${url}" style="display:inline-block;background:linear-gradient(135deg,#2563eb,#1e3a8a);color:#fff;text-decoration:none;padding:14px 32px;border-radius:6px;font-weight:600;">Find My CPA Match &rarr;</a>
</p>
<p>Takes 90 seconds. You'll get matched with up to 5 CPAs in ${prov === 'ON' ? 'Ontario' : prov} within 1 business day.</p>
<p>Sorry about the friction.</p>
<p style="margin-top:28px;">Arthur Kostaras<br>Founder, CanadaAccountants.app<br><a href="mailto:arthur@negotiateandwin.com">arthur@negotiateandwin.com</a></p>
<p style="color:#999;font-size:11px;margin-top:24px;">Reply STOP if you don't want any more emails from us.</p>
</div>`;

        const payload = JSON.stringify({
          from: 'Arthur Kostaras <arthur@canadaaccountants.app>',
          to: r.recipient_email,
          reply_to: 'arthur@negotiateandwin.com',
          subject: `We owe you an apology, the link was broken`,
          html
        });

        const result = await new Promise((resolve, reject) => {
          const req2 = https.request('https://api.resend.com/emails', {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${RESEND_KEY}`,
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(payload)
            },
            timeout: 15000
          }, (res2) => {
            let body = '';
            res2.on('data', c => body += c);
            res2.on('end', () => { try { resolve(JSON.parse(body)); } catch { resolve({ error: 'parse_error' }); } });
          });
          req2.on('error', reject);
          req2.on('timeout', () => { req2.destroy(); reject(new Error('timeout')); });
          req2.write(payload);
          req2.end();
        });

        if (result.id) {
          sent++;
          await pool.query(
            `INSERT INTO founder_outreach_log (recipient_email, recipient_name, platform, resend_id) VALUES ($1, $2, $3, $4)`,
            [r.recipient_email, firstName, 'c2_recovery', result.id]
          ).catch(() => {});
        } else {
          failed++;
          errors.push({ email: r.recipient_email, error: result.error || 'no id returned' });
        }

        // Rate limit: 1 per 4 seconds = ~12 minutes for 174
        await new Promise(r => setTimeout(r, 4000));
      } catch (e) {
        failed++;
        errors.push({ email: r.recipient_email, error: e.message });
      }
    }
    console.log(`[C2 Recovery] Complete: sent=${sent}, failed=${failed}`);
  } catch (e) {
    if (!res.headersSent) res.status(500).json({ error: e.message });
  }
});

// C2 SME demand-side metrics: how many SME clicks led to find-cpa submissions?
app.get('/api/admin/c2-demand-metrics', async (req, res) => {
  try {
    // C2 send funnel
    const c2Funnel = await pool.query(`
      SELECT
        COUNT(*) AS sent,
        COUNT(*) FILTER (WHERE status IN ('delivered','opened','clicked','bounced','complained')) AS delivered_or_better,
        COUNT(*) FILTER (WHERE opened_at IS NOT NULL) AS opened,
        COUNT(*) FILTER (WHERE clicked_at IS NOT NULL) AS clicked,
        COUNT(*) FILTER (WHERE bounced_at IS NOT NULL) AS bounced
      FROM outreach_emails WHERE campaign_id = 2
    `);

    // SME submissions in each table (multiple possible storage locations)
    const friction = await pool.query(`
      SELECT COUNT(*) AS total,
             COUNT(*) FILTER (WHERE created_at >= '2026-04-08') AS since_c2_launch
      FROM sme_friction_requests
    `).catch(() => ({ rows: [{ total: 0, since_c2_launch: 0 }] }));

    const csr = await pool.query(`
      SELECT COUNT(*) AS total,
             COUNT(*) FILTER (WHERE created_at >= '2026-04-08') AS since_c2_launch
      FROM client_search_requests
    `).catch(() => ({ rows: [{ total: 0, since_c2_launch: 0 }] }));

    const cp = await pool.query(`
      SELECT COUNT(*) AS total,
             COUNT(*) FILTER (WHERE created_at >= '2026-04-08') AS since_c2_launch
      FROM client_profiles
    `).catch(() => ({ rows: [{ total: 0, since_c2_launch: 0 }] }));

    // Match: SME clicks whose recipient_email shows up as a search submitter
    const matched = await pool.query(`
      SELECT COUNT(DISTINCT oe.recipient_email) AS clicked_then_searched
      FROM outreach_emails oe
      WHERE oe.campaign_id = 2 AND oe.clicked_at IS NOT NULL
        AND (
          LOWER(oe.recipient_email) IN (SELECT LOWER(contact_email) FROM sme_friction_requests WHERE contact_email IS NOT NULL)
          OR LOWER(oe.recipient_email) IN (SELECT LOWER(contact_email) FROM client_profiles WHERE contact_email IS NOT NULL)
          OR LOWER(oe.recipient_email) IN (SELECT LOWER(email) FROM client_search_requests WHERE email IS NOT NULL)
        )
    `).catch(() => ({ rows: [{ clicked_then_searched: 0 }] }));

    // Bounce rate breakdown
    const bounceDetails = await pool.query(`
      SELECT recipient_email, status, bounced_at FROM outreach_emails
      WHERE campaign_id = 2 AND status = 'bounced'
      ORDER BY bounced_at DESC NULLS LAST LIMIT 5
    `).catch(() => ({ rows: [] }));

    // SME data source check - where do scraped_smes come from?
    const smeSource = await pool.query(`
      SELECT source, COUNT(*) AS total, COUNT(*) FILTER (WHERE contact_email IS NOT NULL) AS with_email
      FROM scraped_smes GROUP BY source ORDER BY total DESC LIMIT 10
    `).catch(() => ({ rows: [] }));

    const f = c2Funnel.rows[0];
    const click_rate = f.delivered_or_better > 0 ? (f.clicked / f.delivered_or_better * 100).toFixed(2) : '0';
    const bounce_rate = f.sent > 0 ? (f.bounced / f.sent * 100).toFixed(2) : '0';

    res.json({
      c2_funnel: {
        ...f,
        click_rate_pct: click_rate,
        bounce_rate_pct: bounce_rate
      },
      submissions_since_c2_launch: {
        sme_friction_requests: friction.rows[0],
        client_search_requests: csr.rows[0],
        client_profiles: cp.rows[0]
      },
      clicked_then_searched: matched.rows[0].clicked_then_searched,
      recent_bounces: bounceDetails.rows,
      sme_data_sources: smeSource.rows
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Backfill diagnostic: friction matches where professional was NOT notified
app.get('/api/admin/unnotified-matches', async (req, res) => {
  try {
    const rows = await pool.query(`
      SELECT fm.match_id, fm.request_id, fm.cpa_id, fm.cpa_name, fm.match_score,
             fm.professional_notified_at, fm.created_at,
             COALESCE(cp.email, sc.enriched_email, sc.email) AS cpa_email,
             COALESCE(cp.first_name, sc.first_name) AS first_name,
             sc.city, sc.province
      FROM friction_matches fm
      LEFT JOIN scraped_cpas sc ON sc.id = CAST(fm.cpa_id AS INTEGER)
      LEFT JOIN cpa_profiles cp ON cp.user_id = sc.claimed_by
      WHERE fm.professional_notified_at IS NULL
      ORDER BY fm.created_at DESC
    `);
    res.json({ total_unnotified: rows.rows.length, matches: rows.rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Investigate ACC conversions
app.get('/api/admin/conversions-debug', async (req, res) => {
  try {
    const conv = await pool.query(`
      SELECT oe.id, oe.recipient_email, oe.recipient_name, oe.campaign_id,
             oe.converted, oe.converted_at, oe.converted_user_id,
             c.name as campaign_name,
             u.email as user_email, u.created_at as user_created,
             u.subscription_tier, u.subscription_status, u.stripe_customer_id
      FROM outreach_emails oe
      LEFT JOIN outreach_campaigns c ON c.id = oe.campaign_id
      LEFT JOIN users u ON u.id = oe.converted_user_id
      WHERE oe.converted = true
      ORDER BY oe.converted_at DESC
    `);
    const campaignTotals = await pool.query(`
      SELECT id, name, total_converted FROM outreach_campaigns
      WHERE COALESCE(total_converted, 0) > 0 ORDER BY total_converted DESC
    `);
    const allPaying = await pool.query(`
      SELECT id, email, subscription_tier, subscription_status, stripe_customer_id, created_at
      FROM users WHERE subscription_status = 'active' ORDER BY created_at DESC
    `);
    res.json({ converted_emails: conv.rows, campaign_counters: campaignTotals.rows, paying_users: allPaying.rows });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/admin/outreach/reengage-clicked', async (req, res) => {
  try {
    const { subject_template, body_template, daily_limit = 300 } = req.body;
    if (!subject_template || !body_template) {
      return res.status(400).json({ error: 'subject_template and body_template required' });
    }

    // Create campaign
    const campResult = await pool.query(
      `INSERT INTO outreach_campaigns (name, type, subject_template, body_template, daily_limit, total_limit, status, max_sequence, follow_up_delay_days)
       VALUES ($1, 'cpa', $2, $3, $4, 300, 'active', 1, 0) RETURNING id`,
      ['CPA Re-engagement — Claim Page Fix', subject_template, body_template, daily_limit]
    );
    const campaignId = campResult.rows[0].id;

    // Get clicked-no-claim CPAs with their recipient_id
    const clicked = await pool.query(`
      SELECT DISTINCT ON (oe.recipient_email)
             oe.recipient_email, oe.recipient_name, oe.recipient_id
      FROM outreach_emails oe
      LEFT JOIN scraped_cpas sc ON sc.id = oe.recipient_id
      WHERE oe.clicked_at IS NOT NULL
        AND oe.recipient_type = 'cpa'
        AND (sc.claim_status IS NULL OR sc.claim_status != 'claimed')
        AND oe.recipient_email NOT IN (SELECT email FROM outreach_unsubscribes)
      ORDER BY oe.recipient_email, oe.clicked_at DESC
    `);

    let queued = 0;
    const crypto = require('crypto');
    for (const r of clicked.rows) {
      const unsubToken = crypto.randomBytes(24).toString('hex');
      await pool.query(
        `INSERT INTO outreach_emails (campaign_id, recipient_type, recipient_id, recipient_email, recipient_name, status, unsubscribe_token, variant_index, sequence_number)
         VALUES ($1, 'cpa', $2, $3, $4, 'queued', $5, 0, 1)`,
        [campaignId, r.recipient_id, r.recipient_email, r.recipient_name, unsubToken]
      );
      queued++;
    }

    // Update campaign queued count
    await pool.query(
      `UPDATE outreach_campaigns SET total_queued = $2, updated_at = NOW() WHERE id = $1`,
      [campaignId, queued]
    );

    res.json({ success: true, campaignId, queued, message: `Campaign C${campaignId} created with ${queued} re-engagement emails queued` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Manual queue trigger (admin only)
app.post('/api/admin/outreach/process-queue', async (req, res) => {
  try {
    outreachEngine.processQueue().catch(err => console.error('[Outreach] Manual queue error:', err.message));
    res.json({ success: true, message: 'Queue processing triggered' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Reconcile email delivery statuses from Resend API
app.post('/api/admin/outreach/reconcile', async (req, res) => {
  try {
    const result = await outreachEngine.reconcileStatuses();
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Validate all queued emails via ZeroBounce before sending
app.post('/api/admin/outreach/validate-queued', async (req, res) => {
  try {
    outreachEngine.validateQueued().catch(err =>
      console.error('[Outreach] Queue validation error:', err.message)
    );
    res.json({ success: true, message: 'Queue validation started' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Outreach pipeline health
app.get('/api/outreach/health', async (req, res) => {
  try {
    const today = await pool.query(`SELECT COUNT(*) FROM outreach_emails WHERE sent_at >= (NOW() AT TIME ZONE 'America/Toronto')::date`);
    // Full Toronto calendar day before today. The 07:00 daily digest reads this
    // because sent_today is always near zero when it fires.
    const yesterday = await pool.query(`SELECT COUNT(*) FROM outreach_emails WHERE sent_at >= (NOW() AT TIME ZONE 'America/Toronto')::date - INTERVAL '1 day' AND sent_at < (NOW() AT TIME ZONE 'America/Toronto')::date`);
    const queued = await pool.query(`SELECT COUNT(*) FROM outreach_emails WHERE status = 'queued'`);
    const bounced7d = await pool.query(`SELECT COUNT(*) FROM outreach_emails WHERE status = 'bounced' AND sent_at > NOW() - INTERVAL '7 days'`);
    const unsub7d = await pool.query(`SELECT COUNT(*) FROM outreach_unsubscribes WHERE unsubscribed_at > NOW() - INTERVAL '7 days'`);
    const campaigns = await pool.query(`SELECT id, name, status, daily_limit, total_sent FROM outreach_campaigns WHERE status = 'active'`);
    const claims = await pool.query(`
      SELECT COUNT(*) FROM (
        SELECT email FROM cpa_profiles WHERE email NOT IN ('sarah.johnson@testcpa.com','sarah.williams@testcpa.com','akrosfinancial@gmail.com','arthur@negotiateandwin.com')
        UNION
        SELECT COALESCE(enriched_email, email) FROM scraped_cpas WHERE claim_status = 'claimed'
      ) AS all_claims
    `).catch(() => ({ rows: [{ count: 0 }] }));
    const outreachConv = await pool.query(`SELECT COALESCE(SUM(total_converted), 0) AS conv FROM outreach_campaigns`).catch(() => ({ rows: [{ conv: 0 }] }));
    const paidSubs = await pool.query(`SELECT COUNT(*) FROM cpa_subscriptions WHERE status = 'active'`).catch(() => ({ rows: [{ count: 0 }] }));
    const revQuery = await pool.query(`SELECT COALESCE(SUM(CASE WHEN tier = 'enterprise' THEN 599 WHEN tier = 'professional' THEN 299 WHEN tier = 'associate' THEN 199 ELSE 0 END), 0) AS mrr FROM cpa_subscriptions WHERE status = 'active' AND tier != 'free'`).catch(err => {
      console.error('[Pipeline Monitor] MRR query failed (reporting 0):', err.message);
      return { rows: [{ mrr: 0 }] };
    });
    const demandClients = await pool.query(`SELECT COUNT(*) FROM client_profiles WHERE contact_email NOT ILIKE 'arthur@%' AND contact_email NOT ILIKE 'arthur+%' AND contact_email NOT ILIKE '%negotiateandwin%' AND contact_email NOT ILIKE '%akrosfinancial%' AND contact_email NOT ILIKE '%@test.%' AND contact_email NOT ILIKE '%@testcpa%' AND contact_email NOT ILIKE '%@example.%'`).catch(() => ({ rows: [{ count: 0 }] }));
    const demandContact = await pool.query(`SELECT COUNT(*) FROM contact_submissions`).catch(() => ({ rows: [{ count: 0 }] }));
    const matchedLeads = await pool.query(`SELECT COUNT(*) FROM friction_matches fm WHERE NOT EXISTS (SELECT 1 FROM sme_friction_requests r WHERE r.request_id = fm.request_id AND (r.contact_info->>'email' ILIKE 'arthur@%' OR r.contact_info->>'email' ILIKE 'arthur+%' OR r.contact_info->>'email' ILIKE '%negotiateandwin%' OR r.contact_info->>'email' ILIKE '%akrosfinancial%' OR r.contact_info->>'email' ILIKE '%@test.%' OR r.contact_info->>'email' ILIKE '%@testcpa%' OR r.contact_info->>'email' ILIKE '%@example.%'))`).catch(() => ({ rows: [{ count: 0 }] }));
    const contacts7d = await pool.query(`SELECT COUNT(*) FROM contact_submissions WHERE created_at > NOW() - INTERVAL '7 days'`).catch(() => ({ rows: [{ count: 0 }] }));
    res.json({
      sent_today: parseInt(today.rows[0].count),
      sent_yesterday: parseInt(yesterday.rows[0].count),
      queued: parseInt(queued.rows[0].count),
      bounced_7d: parseInt(bounced7d.rows[0].count),
      unsubscribed_7d: parseInt(unsub7d.rows[0].count),
      active_campaigns: campaigns.rows,
      total_claimed: parseInt(claims.rows[0].count),
      outreach_converted: parseInt(outreachConv.rows[0].conv),
      paid_subscribers: parseInt(paidSubs.rows[0].count),
      monthly_revenue: parseInt(revQuery.rows[0].mrr),
      demand_submissions: parseInt(demandClients.rows[0].count) + parseInt(demandContact.rows[0].count),
      matched_leads: parseInt(matchedLeads.rows[0].count),
      contacts_7d: parseInt(contacts7d.rows[0].count),
      schedule: '9 AM & 2 PM ET daily'
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// =====================================================
// REFERRAL SYSTEM
// =====================================================

const referralLimiter = rateLimit({ windowMs: 24 * 60 * 60 * 1000, max: 10, message: { error: 'Referral limit reached (10/day)' } });

app.post('/api/referrals/send', authenticateToken, referralLimiter, async (req, res) => {
  try {
    const { email, name, message } = req.body;
    if (!email) return res.status(400).json({ error: 'Referee email is required' });

    const referralCode = `ref_${crypto.randomBytes(6).toString('hex')}`;

    // Get referrer info
    const referrer = await pool.query(
      `SELECT u.id, cp.first_name, cp.last_name FROM users u LEFT JOIN cpa_profiles cp ON u.id = cp.user_id WHERE u.id = $1`,
      [req.user.userId]
    );
    const referrerName = referrer.rows[0] ? `${referrer.rows[0].first_name || ''} ${referrer.rows[0].last_name || ''}`.trim() || 'A colleague' : 'A colleague';

    await pool.query(
      `INSERT INTO referrals (referrer_id, referee_email, referee_name, referee_firm, referral_code) VALUES ($1, $2, $3, $4, $5)`,
      [req.user.userId, email, name || null, req.body.firm || null, referralCode]
    );

    sendReferralEmail({ referrerName, refereeName: name, refereeEmail: email, referralCode, message }).catch(err => {
      console.error('[Referral] Email send error:', err.message);
    });

    res.json({ success: true, referralCode, message: 'Referral invitation sent' });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'You have already referred this email' });
    console.error('[Referral] Error:', error.message);
    res.status(500).json({ error: 'Failed to send referral' });
  }
});

app.get('/api/referrals/mine', authenticateToken, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, referee_email, referee_name, status, referral_code, created_at, converted_at FROM referrals WHERE referrer_id = $1 ORDER BY created_at DESC`,
      [req.user.userId]
    );
    const credits = await pool.query(`SELECT referral_credits FROM users WHERE id = $1`, [req.user.userId]);
    res.json({ referrals: result.rows, credits: credits.rows[0]?.referral_credits || 0 });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch referrals' });
  }
});

app.get('/api/referrals/verify/:code', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT r.referee_name, r.status, u.id as referrer_user_id, cp.first_name, cp.last_name, cp.firm_name
       FROM referrals r JOIN users u ON r.referrer_id = u.id LEFT JOIN cpa_profiles cp ON u.id = cp.user_id
       WHERE r.referral_code = $1`,
      [req.params.code]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Invalid referral code' });
    const row = result.rows[0];
    res.json({ valid: true, referrerName: `${row.first_name || ''} ${row.last_name || ''}`.trim(), referrerFirm: row.firm_name });
  } catch (error) {
    res.status(500).json({ error: 'Failed to verify referral code' });
  }
});

// =====================================================
// PROFILE SEARCH (used by directory)
// =====================================================
// NOTE: The legacy two-email "verification handshake" claim flow was removed
// 2026-04-08 after confirming zero historical usage across all 3 platforms
// (most_recent_claim_request was null on every row of scraped_cpas). The
// canonical claim flow is now /api/claim/instant — see /api/c/:id redirect.

app.get('/api/professionals/search', async (req, res) => {
  try {
    const { name, city, province } = req.query;
    if (!name || name.length < 2) return res.status(400).json({ error: 'Name must be at least 2 characters' });

    let query = `SELECT id, first_name, last_name, firm_name, city, province, designation, claim_status FROM scraped_cpas WHERE (first_name || ' ' || last_name) ILIKE $1 AND NOT ${GATED_SQL}`;
    const params = [`%${name}%`];
    if (city) { params.push(`%${city}%`); query += ` AND city ILIKE $${params.length}`; }
    if (province) { params.push(province); query += ` AND province = $${params.length}`; }
    query += ` LIMIT 20`;

    const result = await pool.query(query, params);
    res.json({ results: result.rows });
  } catch (error) {
    res.status(500).json({ error: 'Search failed' });
  }
});

// =====================================================
// STRIPE SUBSCRIPTION ROUTES
// =====================================================

app.post('/api/stripe/create-checkout-session', async (req, res) => {
  try {
    const { priceId: frontendPriceId, planType, email, profileId, tier, interval } = req.body;
    const lookupKey = frontendPriceId || planType || tier;
    const stripePriceId = STRIPE_PRICES[lookupKey];
    if (!stripePriceId) return res.status(400).json({ error: `Invalid plan: ${lookupKey}` });

    let customerEmail = email;
    let cpaProfileId = profileId;
    let userId = null;
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      try {
        const decoded = jwt.verify(authHeader.split(' ')[1], JWT_SECRET);
        customerEmail = customerEmail || decoded.email;
        userId = decoded.userId;
        if (!cpaProfileId) {
          const profileResult = await pool.query('SELECT id FROM cpa_profiles WHERE user_id = $1', [decoded.userId]);
          if (profileResult.rows.length > 0) cpaProfileId = profileResult.rows[0].id.toString();
        }
      } catch (e) { /* proceed with email */ }
    }

    if (!customerEmail) return res.status(400).json({ error: 'Email is required' });

    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      payment_method_types: ['card'],
      line_items: [{ price: stripePriceId, quantity: 1 }],
      success_url: `${FRONTEND_URL}/admin?upgraded=true`,
      cancel_url: `${FRONTEND_URL}/admin?upgraded=false`,
      metadata: {
        cpa_profile_id: cpaProfileId || '',
        plan_type: tier || planType || lookupKey,
        interval: interval || 'monthly',
        userId: userId ? String(userId) : '',
        tier: tier || planType || lookupKey
      },
      customer_email: customerEmail
    });

    res.json({ success: true, sessionId: session.id, url: session.url });
  } catch (error) {
    console.error('Stripe checkout error:', error);
    res.status(500).json({ error: 'Failed to create checkout session', details: error.message });
  }
});

// On-demand Stripe Checkout for emailed and post-application links, in two steps
// so mail-security scanners cannot create sessions. Gateways such as Safe Links
// GET every link in a message; a GET used to create a Stripe session, so each
// scanned email showed up as expired "email_checkout" sessions that looked like
// buyer interest. Stripe sessions expire after 24h, so emails still carry this
// link rather than a pre-generated session URL. Now:
//   GET  /api/checkout/:tier  -> a one-button page (creates nothing)
//   POST /api/checkout/:tier  -> creates the session and 303s to Stripe
function checkoutEscape(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function checkoutParams(src) {
  return { email: String(src.email || '').trim(), name: String(src.name || ''), appId: String(src.app || '') };
}

function checkoutPage(tier, { email, name, appId }) {
  const label = baseTier(tier).charAt(0).toUpperCase() + baseTier(tier).slice(1);
  const interval = /_yearly$/.test(tier) ? 'yearly' : 'monthly';
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="robots" content="noindex,nofollow"><title>Secure checkout - CanadaAccountants</title>
<style>body{font-family:Arial,sans-serif;max-width:560px;margin:56px auto;padding:0 20px;color:#333;line-height:1.6}
h1{color:#1e3a8a;font-size:24px;margin:0 0 8px}button{background:linear-gradient(135deg,#2563eb,#1e3a8a);color:#fff;border:none;padding:14px 28px;border-radius:6px;font-size:16px;font-weight:600;cursor:pointer}
.muted{color:#888;font-size:13px;margin-top:28px}</style></head>
<body><h1>CanadaAccountants ${checkoutEscape(label)} plan</h1>
<p>You're about to start the ${checkoutEscape(label)} plan (${interval}) for <strong>${checkoutEscape(email)}</strong>. Payment is handled securely by Stripe.</p>
<form method="POST" action="/api/checkout/${encodeURIComponent(tier)}">
<input type="hidden" name="email" value="${checkoutEscape(email)}"><input type="hidden" name="name" value="${checkoutEscape(name)}"><input type="hidden" name="app" value="${checkoutEscape(appId)}">
<button type="submit">Continue to secure checkout</button></form>
<p class="muted">Questions? Write to <a href="mailto:arthur@negotiateandwin.com">arthur@negotiateandwin.com</a>.</p></body></html>`;
}

app.get('/api/checkout/:tier', (req, res) => {
  const tier = req.params.tier;
  const params = checkoutParams(req.query);
  if (!STRIPE_PRICES[tier]) return res.status(400).send('Invalid tier. Valid: associate, professional, enterprise');
  if (!params.email) return res.status(400).send('Email required');
  res.set('Cache-Control', 'no-store');
  res.type('html').send(checkoutPage(tier, params));
});

app.post('/api/checkout/:tier', express.urlencoded({ extended: false }), async (req, res) => {
  try {
    const tier = req.params.tier;
    const { email, name, appId } = checkoutParams(req.body || {});

    const priceId = STRIPE_PRICES[tier];
    if (!priceId) return res.status(400).send('Invalid tier. Valid: associate, professional, enterprise');
    if (!email) return res.status(400).send('Email required');
    // Carry the payer's ids so the webhook can grant perks (it also falls back to email).
    const known = await resolvePayerByEmail(email).catch(() => ({ userId: null, cpaProfileId: null }));

    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      payment_method_types: ['card'],
      line_items: [{ price: priceId, quantity: 1 }],
      success_url: `${FRONTEND_URL}/checkout-success?upgraded=true&tier=${tier}`,
      cancel_url: `${FRONTEND_URL}/pricing`,
      customer_email: email,
      metadata: {
        source: appId ? 'auto_approved_application' : 'email_checkout',
        application_id: appId,
        tier,
        name,
        cpa_profile_id: known.cpaProfileId || '',
        userId: known.userId || '',
      },
      allow_promotion_codes: true,
    });

    res.redirect(303, session.url);
  } catch (error) {
    console.error('[Checkout] Error:', error.message);
    res.status(500).send('Unable to create checkout session. Please try again or contact support.');
  }
});

app.get('/api/stripe/subscription-status', authenticateToken, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT cs.* FROM cpa_subscriptions cs JOIN cpa_profiles cp ON cs.cpa_profile_id::text = cp.id::text WHERE cp.user_id = $1`,
      [req.user.userId]
    );
    res.json({ success: true, subscription: result.rows[0] || null });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch subscription', details: error.message });
  }
});

app.post('/api/stripe/create-portal-session', authenticateToken, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT cs.stripe_customer_id FROM cpa_subscriptions cs JOIN cpa_profiles cp ON cs.cpa_profile_id::text = cp.id::text WHERE cp.user_id = $1`,
      [req.user.userId]
    );
    if (!result.rows[0]?.stripe_customer_id) return res.status(400).json({ error: 'No Stripe customer found' });
    const session = await stripe.billingPortal.sessions.create({
      customer: result.rows[0].stripe_customer_id,
      return_url: `${FRONTEND_URL}/cpa-dashboard`
    });
    res.json({ success: true, url: session.url });
  } catch (error) {
    res.status(500).json({ error: 'Failed to create portal session', details: error.message });
  }
});

// =====================================================
// BOT CLICK FILTER — real human visit beacon
// =====================================================

// Add is_bot_click column if it doesn't exist
pool.query(`ALTER TABLE outreach_emails ADD COLUMN IF NOT EXISTS is_bot_click BOOLEAN DEFAULT false`).catch(() => {}); // non-critical, fire-and-forget
pool.query(`ALTER TABLE outreach_emails ADD COLUMN IF NOT EXISTS real_visit_at TIMESTAMPTZ`).catch(() => {}); // non-critical, fire-and-forget

// POST /api/claim/real-visit — called by claim page JS to record a real human visit
// Organic claim-capture: a visitor on a public profile page clicks "Is this you? Claim your profile".
// Records the intent (plus any optional contact) and alerts admin. The only email here goes to
// ADMIN_EMAIL (not a professional/requester), so it is allowed under the ACC moratorium.
app.post('/api/claim/attempt', async (req, res) => {
  try {
    const { pid, email, name, source_page } = req.body || {};
    const cpaId = parseInt(pid, 10);
    if (!Number.isInteger(cpaId)) return res.status(400).json({ error: 'valid pid required' });

    const cpa = await pool.query(
      'SELECT id, first_name, last_name, email AS profile_email, city, province FROM cpa_profiles WHERE id = $1',
      [cpaId]
    );
    if (cpa.rows.length === 0) return res.status(404).json({ error: 'profile not found' });
    const p = cpa.rows[0];

    const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip || null;
    await pool.query(
      `INSERT INTO organic_claim_attempts (cpa_id, email, name, visitor_ip, user_agent, source_page)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [cpaId, (email || '').trim() || null, (name || '').trim() || null, ip, req.headers['user-agent'] || null, source_page || 'profile']
    );

    try {
      await sendEmail({
        to: process.env.ADMIN_EMAIL || 'arthur@negotiateandwin.com',
        subject: `Organic claim attempt: ${p.first_name || ''} ${p.last_name || ''} (cpa ${cpaId})`,
        html: `<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;">
          <h2 style="font-size:18px;color:#1a1a1a;">Organic claim attempt</h2>
          <p><strong>Profile:</strong> ${p.first_name || ''} ${p.last_name || ''} (id ${cpaId}, ${p.city || ''} ${p.province || ''})</p>
          <p><strong>Profile email on file:</strong> ${p.profile_email || 'none'}</p>
          <p><strong>Submitted contact:</strong> ${name || 'none'} / ${email || 'none'}</p>
          <p><strong>Source:</strong> ${source_page || 'profile'} &middot; IP ${ip || 'n/a'}</p>
          <p style="color:#888;font-size:12px;">${new Date().toISOString()}</p>
        </div>`,
      });
    } catch (alertErr) {
      console.error('[ClaimAttempt] admin alert failed:', alertErr.message);
    }

    res.json({ success: true });
  } catch (err) {
    console.error('[ClaimAttempt] error:', err.message);
    res.status(500).json({ error: 'failed to record claim attempt' });
  }
});

app.post('/api/claim/real-visit', async (req, res) => {
  try {
    const { ref } = req.body;
    if (!ref) return res.status(400).json({ error: 'ref required' });

    await pool.query(
      `UPDATE outreach_emails SET real_visit_at = NOW(), is_bot_click = false WHERE unsubscribe_token = $1`,
      [ref]
    );

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Queue diagnostic: simulates processQueue logic and reports what would happen
app.get('/api/admin/queue-diagnostic', async (req, res) => {
  try {
    const now = new Date();
    const day = now.getDay();
    const isWeekend = (day === 0 || day === 6);
    const nowUTC = now.getUTCHours();

    // Inline province check
    const PROV_TZ = { NL:14,NS:14,NB:14,PE:14,ON:15,QC:15,MB:16,SK:16,AB:17,BC:18 };
    const inWindow = Object.entries(PROV_TZ).filter(([,h]) => nowUTC >= h-2 && nowUTC <= h+7).map(([p]) => p);

    // Bounce check
    const bounceResult = await pool.query(`SELECT COUNT(*) FILTER (WHERE status='bounced') AS bounced, COUNT(*) AS total FROM outreach_emails WHERE sent_at >= NOW() - INTERVAL '2 hours' AND status IN ('sent','delivered','opened','clicked','bounced','complained')`);
    const bounced = parseInt(bounceResult.rows[0].bounced);
    const bounceTotal = parseInt(bounceResult.rows[0].total);

    // Active campaigns matching sendTypes
    const campaigns = await pool.query(`SELECT id, name, type, send_type, daily_limit, status FROM outreach_campaigns WHERE status = 'active' AND COALESCE(send_type, 'cold') = ANY($1)`, [['cold','warm']]);

    const campaignDiag = [];
    for (const c of campaigns.rows) {
      const effectiveLimit = isWeekend ? Math.ceil(c.daily_limit / 2) : c.daily_limit;
      const todayCount = await pool.query(`SELECT COUNT(*) FROM outreach_emails WHERE campaign_id = $1 AND sent_at >= (NOW() AT TIME ZONE 'America/Toronto')::date`, [c.id]);
      const sentToday = parseInt(todayCount.rows[0].count);

      let queuedCount = 0;
      if (c.type === 'cpa') {
        const q = await pool.query(`SELECT COUNT(*) FROM outreach_emails oe LEFT JOIN scraped_cpas sc ON sc.id = oe.recipient_id WHERE oe.campaign_id = $1 AND oe.status = 'queued' AND oe.recipient_type = 'cpa' AND (sc.province IS NULL OR sc.province = ANY($2::text[]))`, [c.id, inWindow]);
        queuedCount = parseInt(q.rows[0].count);
      } else if (c.type === 'sme') {
        const q = await pool.query(`SELECT COUNT(*) FROM outreach_emails oe LEFT JOIN scraped_smes ss ON ss.id = oe.recipient_id WHERE oe.campaign_id = $1 AND oe.status = 'queued' AND oe.recipient_type = 'sme' AND (ss.province IS NULL OR ss.province = ANY($2::text[]))`, [c.id, inWindow]);
        queuedCount = parseInt(q.rows[0].count);
      }

      campaignDiag.push({
        id: c.id, name: c.name, type: c.type, send_type: c.send_type,
        daily_limit: c.daily_limit, effective_limit: effectiveLimit,
        sent_today: sentToday, at_limit: sentToday >= effectiveLimit,
        queued_in_window: queuedCount
      });
    }

    res.json({
      day, isWeekend, nowUTC, inWindowProvinces: inWindow,
      bounceCheck: { bounced, total: bounceTotal, wouldPause: bounceTotal >= 50 && bounced/bounceTotal > 0.15 },
      processing: outreachEngine.processing,
      currentStep: outreachEngine._step || 'idle',
      stepDurationMs: outreachEngine._stepTime ? Date.now() - outreachEngine._stepTime : 0,
      campaigns: campaignDiag
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Reset stuck processing flag (if processQueue crashed without hitting finally block)
// Direct batch send: bypasses processQueue, sends N emails from a specific campaign.
// Used when processQueue is hanging. Respects province window + daily limits.
app.post('/api/admin/send-personal-email', async (req, res) => {
  try {
    const { to, subject, html, text } = req.body || {};
    if (!to || !subject || !html) return res.status(400).json({ error: 'to, subject, html required' });
    const result = await sendEmail({
      to, subject, html,
      text: text || html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
      from: req.body.from || 'CanadaAccountants <info@canadaaccountants.app>',
      replyTo: req.body.replyTo || 'arthur@negotiateandwin.com'
    });
    if (!result || result.success === false) return res.status(500).json({ error: 'send failed', detail: result });
    res.json({ success: true, id: result.id });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/admin/direct-send', async (req, res) => {
  try {
    const campaignId = parseInt(req.query.campaign) || 9;
    const limit = Math.min(parseInt(req.query.limit) || 50, 200);
    const dryRun = req.query.execute !== 'true';

    // Get campaign
    const campResult = await pool.query('SELECT * FROM outreach_campaigns WHERE id = $1', [campaignId]);
    if (campResult.rows.length === 0) return res.status(404).json({ error: 'Campaign not found' });
    const campaign = campResult.rows[0];
    const template = campaign.body_template || campaign.template;
    const subjectTemplate = campaign.subject_template || campaign.subject;
    if (!template) return res.status(400).json({ error: 'Campaign has no template' });

    // Province window
    const nowUTC = new Date().getUTCHours();
    const PROV = { NL:14,NS:14,NB:14,PE:14,ON:15,QC:15,MB:16,SK:16,AB:17,BC:18 };
    const inWindow = Object.entries(PROV).filter(([,h]) => nowUTC >= h-2 && nowUTC <= h+7).map(([p]) => p);

    // Get queued emails in window
    const emails = await pool.query(`
      SELECT oe.* FROM outreach_emails oe
      LEFT JOIN scraped_cpas sc ON sc.id = oe.recipient_id
      WHERE oe.campaign_id = $1 AND oe.status = 'queued' AND oe.recipient_type = 'cpa'
        AND (sc.province IS NULL OR sc.province = ANY($3::text[]))
      ORDER BY oe.queued_at ASC LIMIT $2
    `, [campaignId, limit, inWindow]);

    if (dryRun) {
      return res.json({ mode: 'DRY RUN', campaign: campaign.name, available: emails.rows.length, limit, inWindow, execute_with: '?execute=true&campaign=' + campaignId + '&limit=' + limit });
    }

    // Send
    res.json({ mode: 'EXECUTING', campaign: campaign.name, batch_size: emails.rows.length, status: 'Sending in background' });

    let sent = 0, failed = 0;
    for (const emailRow of emails.rows) {
      try {
        const name = emailRow.recipient_name || 'there';
        const firstName = name.split(/[\s,]+/)[0];
        const subject = (subjectTemplate || '').replace(/\{\{first_name\}\}/g, firstName).replace(/\{\{cpa_name\}\}/g, name);

        const unsubUrl = `${process.env.BACKEND_URL || 'https://canadaaccountants-backend-production-1d8f.up.railway.app'}/api/unsubscribe/${emailRow.unsubscribe_token}`;
        let html = template.replace(/\{\{unsubscribe_url\}\}/g, unsubUrl).replace(/\{\{dispute_url\}\}/g, profileDisputes.disputeUrl(emailRow.recipient_id)).replace(/\{\{first_name\}\}/g, firstName).replace(/\{\{cpa_name\}\}/g, name);

        const result = await sendEmail({ to: emailRow.recipient_email, subject, html, from: process.env.FROM_EMAIL });
        if (result && result.success) {
          await pool.query(`UPDATE outreach_emails SET status = 'sent', sent_at = NOW(), resend_email_id = $2, send_day_type = 'weekend', rendered_subject = $3 WHERE id = $1`, [emailRow.id, result.id, subject]);
          sent++;
        } else {
          await pool.query(`UPDATE outreach_emails SET status = 'failed' WHERE id = $1`, [emailRow.id]);
          failed++;
        }
        await new Promise(r => setTimeout(r, 2000));
      } catch (e) {
        console.error(`[DirectSend] Error sending email ${emailRow.id}:`, e.message);
        failed++;
        await pool.query(`UPDATE outreach_emails SET status = 'failed' WHERE id = $1`, [emailRow.id]).catch(() => {});
      }
    }
    console.log(`[DirectSend] C${campaignId}: sent=${sent} failed=${failed}`);
  } catch (e) {
    if (!res.headersSent) res.status(500).json({ error: e.message });
  }
});

// Force-send: bypass processQueue, directly send ONE queued email from C9
app.post('/api/admin/force-send-one', async (req, res) => {
  try {
    const steps = [];
    // Get one queued ON/QC email from C9
    const q = await pool.query(`
      SELECT oe.* FROM outreach_emails oe
      LEFT JOIN scraped_cpas sc ON sc.id = oe.recipient_id
      WHERE oe.campaign_id = 9 AND oe.status = 'queued' AND oe.recipient_type = 'cpa'
        AND sc.province IN ('ON','QC')
      LIMIT 1
    `);
    if (q.rows.length === 0) return res.json({ error: 'No ON/QC queued emails in C9' });
    const emailRow = q.rows[0];
    steps.push({ found: emailRow.recipient_email, id: emailRow.id });

    // Get campaign template
    const camp = await pool.query('SELECT * FROM outreach_campaigns WHERE id = 9');
    const template = camp.rows[0].body_template;
    const subjectTemplate = camp.rows[0].subject_template;

    // Render template (basic variable replacement)
    const name = emailRow.recipient_name || 'there';
    const firstName = name.split(/[\s,]+/)[0];
    let subject = (subjectTemplate || 'Your profile').replace(/\{\{first_name\}\}/g, firstName).replace(/\{\{cpa_name\}\}/g, name);
    let html = template;

    // Send via Resend
    const result = await sendEmail({
      to: emailRow.recipient_email,
      subject,
      html,
      from: process.env.FROM_EMAIL || 'noreply@canadaaccountants.app'
    });
    steps.push({ send_result: result });

    if (result && result.success) {
      await pool.query(`UPDATE outreach_emails SET status = 'sent', sent_at = NOW(), resend_email_id = $2, send_day_type = 'weekend' WHERE id = $1`, [emailRow.id, result.id]);
      steps.push({ status: 'SENT', resend_id: result.id });
    }

    res.json({ steps });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Test send: try to send ONE queued email and report every step
app.post('/api/admin/test-single-send', async (req, res) => {
  try {
    const steps = [];
    // Get one queued email from C9
    const q = await pool.query(`SELECT * FROM outreach_emails WHERE campaign_id = 9 AND status = 'queued' LIMIT 1`);
    if (q.rows.length === 0) return res.json({ error: 'No queued emails in C9' });
    const email = q.rows[0];
    steps.push({ step: 'found_email', id: email.id, to: email.recipient_email, type: email.recipient_type });

    // Province check
    if (email.recipient_id) {
      const prov = await pool.query('SELECT province FROM scraped_cpas WHERE id = $1', [email.recipient_id]);
      const province = prov.rows[0]?.province;
      steps.push({ step: 'province_lookup', province, recipient_id: email.recipient_id });
    }

    // Get campaign
    const camp = await pool.query('SELECT * FROM outreach_campaigns WHERE id = $1', [email.campaign_id]);
    steps.push({ step: 'campaign', name: camp.rows[0]?.name, type: camp.rows[0]?.type, has_template: !!(camp.rows[0]?.body_template || camp.rows[0]?.template) });

    // Check if template exists
    const template = camp.rows[0]?.body_template || camp.rows[0]?.template;
    steps.push({ step: 'template_check', template_length: template?.length || 0, first_50: template?.substring(0, 50) });

    // Check Resend key
    steps.push({ step: 'resend_key', present: !!process.env.RESEND_API_KEY, from: process.env.FROM_EMAIL });

    res.json({ steps });
  } catch (e) {
    res.status(500).json({ error: e.message, stack: e.stack?.split('\n').slice(0,3) });
  }
});

app.post('/api/admin/reset-queue-lock', async (req, res) => {
  const was = outreachEngine.processing;
  outreachEngine.processing = false;
  res.json({ was_locked: was, now: 'unlocked' });
});

// On-demand pipeline monitor — permanent endpoint so we never need temp diagnostics
// for manual monitor fires again. Tech debt #7, closed 2026-04-13.
// Trigger processQueue immediately (admin use)
app.post('/api/admin/trigger-queue', async (req, res) => {
  try {
    outreachEngine.processQueue().catch(err => console.error('[Trigger] processQueue error:', err.message));
    res.json({ success: true, message: 'processQueue triggered' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Fires the daily digest now (same collector and renderer as the 07:00 cron).
// Used for the end-to-end check after a deploy.
app.post('/api/admin/monitor/fire', async (req, res) => {
  try {
    const label = req.query.label || 'ad-hoc';
    const digest = await runDailyDigest(label);
    res.json({ success: true, message: `Daily digest sent: ${label}`, subject: digest.subject, actionCount: digest.actionCount, sendResult: digest.sendResult });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Profile sitemap generator — returns XML sitemap of public profile URLs.
// Used to generate static sitemap files for the frontend GitHub Pages repo.
// Filter = INDEXABLE_SQL (utils/profile-indexability.js), the same predicate the static page
// generator (tools/tier1-pregen/gen-db.js) uses. Two delivery tiers (2026-10-05):
//   ?tier=static  rows with a generated /profile/{id}/ file (static_page_at set); static URL form
//   ?tier=spa     indexable rows with no file; the /profile?id= form the SPA self-canonicalises
//   (no tier)     both, each row at its own canonical form
// The served files are written by gen-db.js in the same run that writes the pages; this route
// is the on-demand equivalent (parity check, drift read, manual regen).
app.get('/api/sitemap-profiles.xml', async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const perPage = 45000; // Under Google's 50K limit
    const offset = (page - 1) * perPage;
    const tier = req.query.tier === 'static' ? 'static' : req.query.tier === 'spa' ? 'spa' : null;
    const where = `${INDEXABLE_SQL}${tier === 'static' ? ` AND ${STATIC_TIER_SQL}` : tier === 'spa' ? ` AND ${SPA_TIER_SQL}` : ''}`;
    const shardName = tier === 'spa' ? 'sitemap-spa' : 'sitemap-profiles';

    const countQ = await pool.query(`SELECT COUNT(*) AS n FROM scraped_cpas WHERE ${where}`);
    const total = parseInt(countQ.rows[0].n, 10);
    const totalPages = Math.ceil(total / perPage);

    if (req.query.index === 'true') {
      // Return sitemap index
      let xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
      xml += '<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n';
      for (let i = 1; i <= totalPages; i++) {
        xml += `  <sitemap><loc>https://canadaaccountants.app/${shardName}-${i}.xml</loc></sitemap>\n`;
      }
      xml += '</sitemapindex>';
      res.set('Content-Type', 'application/xml');
      return res.send(xml);
    }

    const rows = await pool.query(
      `SELECT id, static_page_at FROM scraped_cpas WHERE ${where} ORDER BY id LIMIT $1 OFFSET $2`,
      [perPage, offset]
    );

    let xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
    xml += '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n';
    for (const row of rows.rows) {
      xml += `  <url><loc>${profileUrl(row)}</loc><changefreq>monthly</changefreq></url>\n`;
    }
    xml += '</urlset>';

    res.set('Content-Type', 'application/xml');
    res.set('X-Profile-Count', String(total));
    res.set('X-Profile-Tier', tier || 'all');
    res.send(xml);
  } catch (err) {
    console.error('[Sitemap] Error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Live sitemap readers for the two delivery tiers. Static shards list /profile/{id}/ and
// spa shards list /profile?id={id}; both are read until the first missing shard.
async function readLiveSitemapIds(shardName, re, maxShards = 10) {
  const ids = [];
  for (let shard = 1; shard <= maxShards; shard++) {
    const r = await fetch(`https://canadaaccountants.app/${shardName}-${shard}.xml`);
    if (!r.ok) break;
    const xml = await r.text();
    for (const m of xml.matchAll(re)) ids.push(parseInt(m[1], 10));
  }
  return ids;
}
const readLiveStaticIds = () => readLiveSitemapIds('sitemap-profiles', /\/profile\/(\d+)\//g);
const readLiveSpaIds = () => readLiveSitemapIds('sitemap-spa', /\/profile\?id=(\d+)</g);

// Drift read for the served profile corpus: compares the live sitemap shards on
// canadaaccountants.app (static + spa tiers) against INDEXABLE_SQL right now.
// "listed_not_indexable" are URLs the site still lists for profiles that should be gone or
// held (regen + prune fixes them); "indexable_not_listed" are admissions the next regen would
// add; "tier_mismatch" are ids whose live tier disagrees with static_page_at (run
// POST /api/admin/profile-static-sync, or regen). Read-only; admin umbrella.
app.get('/api/admin/profile-index-drift', async (req, res) => {
  try {
    const [staticIds, spaIds] = await Promise.all([readLiveStaticIds(), readLiveSpaIds()]);
    const liveIds = [...staticIds, ...spaIds];
    const [listedNot, notListed, tierRows] = await Promise.all([
      pool.query(
        `SELECT u.id, s.id IS NULL AS missing, ${INDEXABILITY_COLUMNS}
         FROM unnest($1::int[]) u(id) LEFT JOIN scraped_cpas s ON s.id = u.id
         WHERE s.id IS NULL OR NOT ${INDEXABLE_SQL}`,
        [liveIds]
      ),
      pool.query(
        `SELECT COUNT(*)::int AS n FROM scraped_cpas WHERE ${INDEXABLE_SQL} AND NOT (id = ANY($1::int[]))`,
        [liveIds]
      ),
      pool.query(
        `SELECT id, static_page_at IS NOT NULL AS db_static FROM scraped_cpas WHERE id = ANY($1::int[])`,
        [liveIds]
      ),
    ]);
    const liveStatic = new Set(staticIds);
    const tierMismatch = tierRows.rows.filter(r => r.db_static !== liveStatic.has(r.id)).map(r => r.id);
    const listed = listedNot.rows.map(r => ({
      id: r.id,
      ...(r.missing ? { http_status: 404, reason: 'not_found' } : classifyProfile(r)),
    }));
    const byStatus = {};
    for (const l of listed) byStatus[l.http_status] = (byStatus[l.http_status] || 0) + 1;
    res.json({
      live_sitemap_count: liveIds.length,
      live_static_count: staticIds.length,
      live_spa_count: spaIds.length,
      listed_not_indexable: listed.length,
      listed_not_indexable_by_status: byStatus,
      listed_not_indexable_ids: listed.slice(0, 200),
      indexable_not_listed: notListed.rows[0].n,
      tier_mismatch: tierMismatch.length,
      tier_mismatch_ids: tierMismatch.slice(0, 200),
      read_at: new Date().toISOString(),
    });
  } catch (err) {
    console.error('[ProfileIndexDrift] Error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Realign scraped_cpas.static_page_at with the static files the frontend actually serves,
// read from the live sitemap-profiles-N.xml shards (the parity gate guarantees those list
// exactly the /profile/{id}/ files on disk). Bootstrap after migration 006, or after any
// hand-fix on the frontend; gen-db.js --write keeps the column aligned on normal regens.
// Dry run by default; ?execute=true writes. Admin umbrella.
app.post('/api/admin/profile-static-sync', async (req, res) => {
  try {
    const staticIds = await readLiveStaticIds();
    if (staticIds.length === 0) return res.status(409).json({ error: 'live static sitemap is empty or unreachable; refusing to clear every static_page_at' });
    const [toSet, toClear] = await Promise.all([
      pool.query(`SELECT COUNT(*)::int AS n FROM scraped_cpas WHERE id = ANY($1::int[]) AND static_page_at IS NULL`, [staticIds]),
      pool.query(`SELECT COUNT(*)::int AS n FROM scraped_cpas WHERE static_page_at IS NOT NULL AND NOT (id = ANY($1::int[]))`, [staticIds]),
    ]);
    const plan = { live_static_count: staticIds.length, would_set: toSet.rows[0].n, would_clear: toClear.rows[0].n };
    if (req.query.execute !== 'true') return res.json({ dry_run: true, ...plan });
    const set = await pool.query(`UPDATE scraped_cpas SET static_page_at = NOW() WHERE id = ANY($1::int[]) AND static_page_at IS NULL`, [staticIds]);
    const clear = await pool.query(`UPDATE scraped_cpas SET static_page_at = NULL WHERE static_page_at IS NOT NULL AND NOT (id = ANY($1::int[]))`, [staticIds]);
    res.json({ dry_run: false, ...plan, set: set.rowCount, cleared: clear.rowCount });
  } catch (err) {
    console.error('[ProfileStaticSync] Error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Cleanup test claim records
app.post('/api/admin/cleanup-test-claims', async (req, res) => {
  try {
    const r1 = await pool.query(`UPDATE scraped_cpas SET claim_status = 'unclaimed', claimed_by = NULL WHERE claimed_by IN (SELECT id FROM users WHERE email = 'test-dryrun-audit@example.com')`);
    const r2 = await pool.query(`DELETE FROM users WHERE email = 'test-dryrun-audit@example.com'`);
    res.json({ success: true, cpas_unclaimed: r1.rowCount, users_deleted: r2.rowCount });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// =====================================================
// CLAIM PROFILE ENDPOINTS (free claim flow)
// =====================================================

// GET /api/claim/profile/:refToken — look up scraped profile by outreach unsubscribe_token
// GET /api/c/:recipientId — canonical claim redirect.
// Resolves recipient_id → most recent outreach_emails.unsubscribe_token →
// 302 to /claim-profile?ref=<token>. Single source of truth for every email CTA
// so direct-construction code paths (digest, visitor notif, signal, recovery, etc.)
// don't need the token in scope. Falls back to homepage if no row.
app.get('/api/c/:recipientId', async (req, res) => {
  try {
    const recipientId = parseInt(req.params.recipientId, 10);
    if (!recipientId) return res.redirect(302, `${FRONTEND_URL}/`);
    const r = await pool.query(
      `SELECT unsubscribe_token FROM outreach_emails
       WHERE recipient_id = $1 AND unsubscribe_token IS NOT NULL
       ORDER BY id DESC LIMIT 1`,
      [recipientId]
    );
    if (r.rows.length === 0 || !r.rows[0].unsubscribe_token) {
      return res.redirect(302, `${FRONTEND_URL}/find-cpa`);
    }
    return res.redirect(302, `${FRONTEND_URL}/claim-profile?ref=${r.rows[0].unsubscribe_token}`);
  } catch (error) {
    console.error('[/api/c] Error:', error.message);
    return res.redirect(302, `${FRONTEND_URL}/`);
  }
});

app.get('/api/claim/profile/:refToken', async (req, res) => {
  try {
    const { refToken } = req.params;

    // Look up outreach email by unsubscribe_token
    const outreach = await pool.query(
      `SELECT id, recipient_id, recipient_type, recipient_email FROM outreach_emails WHERE unsubscribe_token = $1`,
      [refToken]
    );
    if (outreach.rows.length === 0) return res.status(404).json({ error: 'Token not found' });

    const { recipient_id, recipient_email } = outreach.rows[0];

    // Fetch scraped CPA profile
    const profile = await pool.query(
      `SELECT id, first_name, last_name, full_name, firm_name, city, province, designation, email, enriched_email, is_misclassified, misclassified_reason, has_enrichment_collision, is_generic_inbox, collision_count, dispute_pending, removed_at FROM scraped_cpas WHERE id = $1`,
      [recipient_id]
    );
    if (profile.rows.length === 0) return res.status(404).json({ error: 'Profile not found' });

    const p = profile.rows[0];

    // Dispute gate (2026-09-07): hidden at the person's request. Same
    // chokepoint as /api/profiles/:id; body carries no personal data.
    if (profileDisputes.hiddenReason(p)) return profileDisputes.sendGone(res, 'Claim Profile', p);

    // Pool-contamination gate: ACC pool came back clean in the 2026-05-11
    // audit (0 records flagged) but the gate is shipped for symmetry +
    // defense against future contamination.
    // Extended 2026-05-13 (Phase A WS B): also gate on has_enrichment_collision
    // and is_generic_inbox; same recovery path for all three flag types.
    if (p.is_misclassified === true || p.has_enrichment_collision === true || p.is_generic_inbox === true) {
      const gateReason = p.is_misclassified ? (p.misclassified_reason || 'misclassified')
                       : p.has_enrichment_collision ? `enrichment_collision(x${p.collision_count})`
                       : 'generic_inbox';
      console.warn(`[Claim Profile] REFUSED 410: id=${p.id} reason=${gateReason}`);
      const displayName = ((p.first_name || '') + ' ' + (p.last_name || '')).trim() || p.full_name || 'this professional';
      return res.status(410).json({
        error: 'Profile no longer available pending review',
        code: 'PROFILE_UNDER_REVIEW',
        message: `This profile is currently under review and not publicly visible. If you are ${displayName} and would like to claim this profile or have it removed, please email arthur@negotiateandwin.com with subject 'Profile Review: ${displayName}'. We'll review and respond within 5 business days.`,
        contact_email: 'arthur@negotiateandwin.com',
        subject_prefix: 'Profile Review:',
        profile_name: displayName
      });
    }

    const rawEmail = p.enriched_email || p.email || recipient_email || '';

    // Generate AI bio + SEO score on the fly — show value BEFORE claiming
    let aiBio = null;
    let seoScore = null;
    try {
      aiBio = await generateBio({
        first_name: p.first_name,
        last_name: p.last_name,
        firm_name: p.firm_name,
        city: p.city,
        province: p.province,
        designation: p.designation,
      }, 'accountants');
    } catch (e) { console.error('[Claim] AI bio generation error:', e.message); }

    try {
      seoScore = calculateSEOScore({
        bio: aiBio,
        phone: null,
        specializations: null,
        firm_name: p.firm_name,
        designation: p.designation,
        city: p.city,
        province: p.province,
        years_experience: null,
        claim_status: 'unclaimed',
        subscription_tier: null,
      });
    } catch (e) { console.error('[Claim] SEO score calculation error (non-critical):', e.message); }

    res.json({
      name: p.full_name || `${p.first_name || ''} ${p.last_name || ''}`.trim(),
      firstName: p.first_name,
      lastName: p.last_name,
      firmName: p.firm_name,
      city: p.city,
      province: p.province,
      credentials: p.designation,
      email: rawEmail,
      aiBio,
      seoScore,
    });
  } catch (error) {
    console.error('[Claim Profile] Error:', error.message);
    res.status(500).json({ error: 'Failed to fetch profile' });
  }
});

// POST /api/claim/instant — instant free claim: create account + claim profile
app.post('/api/claim/instant', async (req, res) => {
  try {
    const { refToken, email, refCode } = req.body;
    if (!refToken || !email) return res.status(400).json({ error: 'refToken and email are required' });

    // Validate refToken
    const outreach = await pool.query(
      `SELECT id, recipient_id, recipient_type, recipient_email FROM outreach_emails WHERE unsubscribe_token = $1`,
      [refToken]
    );
    if (outreach.rows.length === 0) return res.status(404).json({ error: 'Invalid token' });

    const { recipient_id } = outreach.rows[0];

    // Fetch scraped profile
    // 2026-05-18: removed `specializations` from SELECT — column doesn't exist
    // on scraped_cpas (only on cpa_profiles). Was crashing /api/claim/instant
    // with HTTP 500. The INSERT into cpa_profiles below falls back to '[]' via
    // the `scraped.specializations || '[]'` expression when undefined.
    const profile = await pool.query(
      `SELECT id, first_name, last_name, full_name, firm_name, email, enriched_email, claim_status,
              province, city, designation
       FROM scraped_cpas WHERE id = $1`,
      [recipient_id]
    );
    if (profile.rows.length === 0) return res.status(404).json({ error: 'Profile not found' });
    if (profile.rows[0].claim_status === 'claimed') return res.status(409).json({ error: 'Profile already claimed' });

    // Check if user already exists
    const existingUser = await pool.query(`SELECT id FROM users WHERE email = $1`, [email]);
    let userId;

    if (existingUser.rows.length > 0) {
      userId = existingUser.rows[0].id;
    } else {
      // Create new user account with random password (magic link bypasses it)
      const passwordHash = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10);
      const newUser = await pool.query(
        `INSERT INTO users (email, password_hash, user_type) VALUES ($1, $2, 'CPA') RETURNING id`,
        [email, passwordHash]
      );
      userId = newUser.rows[0].id;
    }

    // Referral tracking: if refCode provided, link referrer and grant priority placement
    if (refCode) {
      try {
        const referrer = await pool.query(`SELECT id FROM users WHERE referral_code = $1`, [refCode]);
        if (referrer.rows.length > 0) {
          const referrerId = referrer.rows[0].id;
          await pool.query(`UPDATE users SET referred_by = $1 WHERE id = $2`, [referrerId, userId]);
          await pool.query(`UPDATE users SET priority_placement = true WHERE id = $1`, [referrerId]);
          console.log(`[Referral] User ${userId} referred by ${referrerId}`);
        }
      } catch (refErr) {
        console.error('[Referral] Tracking error:', refErr.message);
      }
    }

    // Mark profile as claimed + founding member
    await pool.query(
      `UPDATE scraped_cpas SET claim_status = 'claimed', claimed_by = $1, founding_member = TRUE WHERE id = $2`,
      [userId, recipient_id]
    );

    // Create cpa_profiles row so dashboard endpoints work.
    // Conflict target is email: production cpa_profiles is unique on id, cpa_id,
    // email and referral_code only (pg_indexes, 2026-09-07). ON CONFLICT (user_id)
    // raised "no unique or exclusion constraint matching the ON CONFLICT
    // specification" on every call into the catch below, so instant claimants
    // got no profile row. Same defect and fix as LAW PR #15 (ledger BP-013).
    // cpa_id is NOT NULL with no default in production (the only such column on
    // cpa_profiles), so it must be supplied; same claim_<user>_<ms> shape the
    // admin backfill endpoint writes. Without it this insert failed a second way.
    const scraped = profile.rows[0];
    try {
      const cpaId = `claim_${userId}_${Date.now()}`;
      await pool.query(
        `INSERT INTO cpa_profiles (cpa_id, user_id, first_name, last_name, email, firm_name, province,
         specializations, subscription_tier, subscription_status, profile_status, is_active, verification_status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'free', 'active', 'active', true, 'pending')
         ON CONFLICT (email) DO NOTHING`,
        [cpaId, userId, scraped.first_name, scraped.last_name, email,
         scraped.firm_name, scraped.province || scraped.city,
         scraped.specializations || '[]']
      );
    } catch (profileErr) {
      console.error('[Claim] Profile creation error (non-fatal):', profileErr.message);
    }

    // Auto-enroll in Post-Claim Welcome sequence
    try {
      const seqs = await pool.query(`SELECT id FROM crm_sequences WHERE name = 'Post-Claim Welcome' AND platform = $1 AND active = true`, ['accountants']);
      if (seqs.rows.length > 0) {
        await sequenceEngine.enroll(recipient_id, seqs.rows[0].id);
        console.log(`[Claim] Auto-enrolled #${recipient_id} in Post-Claim Welcome`);
      }
    } catch (enrollErr) {
      console.error('[Claim] Auto-enrollment error:', enrollErr.message);
    }

    // Track conversion
    outreachEngine.trackConversion(email, userId, refToken).catch(err => {
      console.error('[Claim] trackConversion error:', err.message);
    });

    // Admin notification: new sign-up
    const p = profile.rows[0];
    const claimName = p.full_name || `${p.first_name || ''} ${p.last_name || ''}`.trim();
    sendEmail({
      to: process.env.ADMIN_EMAIL || 'arthur@negotiateandwin.com',
      subject: `NEW SIGN-UP: ${claimName} just claimed their profile on CanadaAccountants`,
      html: `
        <h2 style="color:#059669;">New Profile Claimed!</h2>
        <p><strong>${claimName}</strong> just signed up on CanadaAccountants.app.</p>
        <table style="width:100%;border-collapse:collapse;margin:16px 0;">
          <tr><td style="padding:8px;border:1px solid #e2e8f0;font-weight:bold;background:#f0fdf4;">Name</td><td style="padding:8px;border:1px solid #e2e8f0;">${claimName}</td></tr>
          <tr><td style="padding:8px;border:1px solid #e2e8f0;font-weight:bold;background:#f0fdf4;">Email</td><td style="padding:8px;border:1px solid #e2e8f0;"><a href="mailto:${email}">${email}</a></td></tr>
          <tr><td style="padding:8px;border:1px solid #e2e8f0;font-weight:bold;background:#f0fdf4;">Firm</td><td style="padding:8px;border:1px solid #e2e8f0;">${p.firm_name || '—'}</td></tr>
          <tr><td style="padding:8px;border:1px solid #e2e8f0;font-weight:bold;background:#f0fdf4;">Province</td><td style="padding:8px;border:1px solid #e2e8f0;">${p.province || '—'}</td></tr>
        </table>
        <p style="color:#666;font-size:12px;">Claimed at: ${new Date().toISOString()}</p>
      `,
    }).catch(err => console.error('[Claim] Admin notification error:', err.message));

    // Generate long-lived JWT for magic link (30 days)
    const token = jwt.sign(
      { userId, email, userType: 'CPA' },
      JWT_SECRET,
      { expiresIn: '30d' }
    );

    // Generate magic login link — one click to access dashboard
    const magicLink = `${FRONTEND_URL}/admin?token=${token}`;

    // Generate referral link for post-claim prompt
    let newReferralCode = crypto.randomBytes(16).toString('hex');
    await pool.query(`UPDATE users SET referral_code = $1 WHERE id = $2 AND referral_code IS NULL`, [newReferralCode, userId]);
    const refResult = await pool.query(`SELECT referral_code FROM users WHERE id = $1`, [userId]);
    const referralLink = `${FRONTEND_URL}/join-as-cpa?ref=${refResult.rows[0].referral_code}`;

    // Build tier upgrade buttons using redirect URLs (no pre-generated Stripe sessions)
    const tiers = [
      { key: 'associate', label: 'Associate', price: '$199/mo' },
      { key: 'professional', label: 'Professional', price: '$299/mo' },
      { key: 'enterprise', label: 'Enterprise', price: '$599/mo' },
    ];
    const tierButtonsHtml = tiers.map(t => {
      const url = `${BACKEND_URL}/api/checkout/${t.key}?email=${encodeURIComponent(email)}&name=${encodeURIComponent(claimName)}`;
      const isPrimary = t.key === 'professional';
      const bg = isPrimary ? 'background:linear-gradient(135deg,#059669 0%,#047857 100%);' : 'background:#1e3a8a;';
      const size = isPrimary ? 'font-size:16px;padding:14px 36px;' : 'font-size:14px;padding:10px 28px;';
      return `<tr><td style="${bg}border-radius:6px;${size}text-align:center;">
        <a href="${url}" style="color:#fff;text-decoration:none;font-weight:600;">${t.label} — ${t.price}</a>
      </td></tr><tr><td style="height:10px;"></td></tr>`;
    }).join('');

    // Send magic link email — NO password, NO extra steps
    sendEmail({
      to: email,
      subject: `You're in — access your CanadaAccountants dashboard`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
          <h2 style="color: #1e3a8a;">Your Profile is Claimed!</h2>
          <p>Hello ${profile.rows[0].first_name || 'there'},</p>
          <p>Your professional profile on <strong>CanadaAccountants.app</strong> is now live. Your AI bio is published and visible to clients searching for CPAs in ${profile.rows[0].province || 'your area'}.</p>
          <p style="text-align: center; margin: 30px 0;">
            <a href="${magicLink}" style="display: inline-block; background: linear-gradient(135deg, #2563eb, #1e3a8a); color: white; padding: 16px 40px; border-radius: 8px; text-decoration: none; font-weight: 700; font-size: 16px;">Access Your Dashboard &rarr;</a>
          </p>
          ${tierButtonsHtml ? `
          <div style="margin-top:32px;padding-top:24px;border-top:1px solid #e2e8f0;">
            <h3 style="color:#1e3a8a;margin:0 0 12px;">Upgrade Your Profile</h3>
            <p style="color:#333;font-size:14px;margin:0 0 16px;">Get priority placement, AI-matched client inquiries, and full analytics:</p>
            <table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 auto;">
              ${tierButtonsHtml}
            </table>
          </div>
          ` : ''}
          <p style="color: #666; font-size: 14px;">This link logs you in automatically — no password needed. It expires in 30 days.</p>
          <p style="color: #666; font-size: 14px;">From your dashboard you can edit your bio, update your specializations, and see client matches.</p>
        </div>
      `
    }).catch(err => console.error('[Claim] Magic link email error:', err.message));

    // Delayed personal welcome email — fires 10 min after claim so it arrives
    // after the professional has had time to click the magic link and see their
    // dashboard. Feels like a human noticed they joined, not an automated drip.
    const welcomeFirstName = profile.rows[0].first_name || 'there';
    const welcomeProvince = profile.rows[0].province || 'your area';
    const welcomeFirm = profile.rows[0].firm_name;
    const checkoutUrl = `${BACKEND_URL}/api/checkout/professional?email=${encodeURIComponent(email)}&name=${encodeURIComponent(claimName)}`;
    setTimeout(() => {
      sendEmail({
        to: email,
        subject: `Welcome aboard, ${welcomeFirstName}`,
        html: `
      <div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;color:#222;line-height:1.65;font-size:15px;">
        <p>Hi ${welcomeFirstName},</p>
        <p>I saw you just claimed your profile on CanadaAccountants${welcomeFirm ? ' for ' + welcomeFirm : ''}. Welcome.</p>
        <p>You're one of the first CPAs in ${welcomeProvince} to join the platform. Your profile is live and clients searching for accountants in your area can now find you.</p>
        <p>At $150/hour, five hours of networking costs $750. Your CanadaAccountants subscription costs $199/month. Clients who find you through the platform skip the networking entirely — they're already searching for a CPA in ${welcomeProvince}. One new client covers your subscription many times over.</p>
        <p>When you're ready to upgrade to priority placement and client match notifications:</p>
        <p style="margin:24px 0;text-align:center;">
          <a href="${checkoutUrl}" style="display:inline-block;background:linear-gradient(135deg,#2563eb,#1e3a8a);color:#fff;text-decoration:none;padding:14px 32px;border-radius:6px;font-weight:600;">Upgrade to Professional — $299/mo</a>
        </p>
        <p>If you want to update your bio, add specializations, or have any questions at all, just reply to this email. It comes straight to me.</p>
        <p style="margin-top:28px;">Arthur Kostaras<br>Founder, CanadaAccountants.app<br><a href="mailto:arthur@negotiateandwin.com">arthur@negotiateandwin.com</a></p>
      </div>
    `,
        from: 'Arthur Kostaras <connect@canadaaccountants.app>',
        replyTo: 'arthur@negotiateandwin.com',
      }).catch(err => console.error('[Claim] Welcome email error:', err.message));
      console.log(`[Claim] Welcome + upgrade email sent to ${email} (10 min delayed)`);
    }, 10 * 60 * 1000); // 10 minutes

    res.json({ success: true, token, userId, magicLink, referralLink });
  } catch (error) {
    console.error('[Claim Instant] Error:', error.message);
    res.status(500).json({ error: 'Failed to process instant claim' });
  }
});

// TEMPORARY: Admin password reset (remove after use)
app.post('/api/admin/reset-password', async (req, res) => {
  try {
    const { email, newPassword } = req.body;
    if (!email || !newPassword) return res.status(400).json({ error: 'email and newPassword required' });
    const hash = await bcrypt.hash(newPassword, 10);
    const result = await pool.query('UPDATE users SET password_hash = $1 WHERE email = $2 AND user_type = $3', [hash, email, 'admin']);
    if (result.rowCount === 0) {
      // Create admin if doesn't exist
      await pool.query('INSERT INTO users (email, password_hash, user_type, email_verified, is_active) VALUES ($1, $2, $3, true, true)', [email, hash, 'admin']);
      return res.json({ success: true, action: 'created' });
    }
    res.json({ success: true, action: 'updated', rowsAffected: result.rowCount });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ====== REFERRAL SYSTEM ======

// Ensure referral columns exist
(async () => {
  try {
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_code VARCHAR(64)`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS referred_by INTEGER`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS priority_placement BOOLEAN DEFAULT false`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS subscription_tier VARCHAR(50)`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS subscription_status VARCHAR(50)`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS stripe_customer_id VARCHAR(255)`);
    console.log('[Referral] Schema columns ensured');
  } catch (err) {
    console.error('[Referral] Schema migration error:', err.message);
  }
})();

// One-time backfill on boot: populate referral_code for any user that doesn't
// have one. Idempotent (UPDATE ... WHERE IS NULL); after first successful run,
// subsequent boots find 0 rows and no-op. Runs because the route below now
// returns 404 on null instead of lazy-generating, so existing null users would
// otherwise lose a previously-working response.
(async () => {
  try {
    const nulls = await pool.query(`SELECT id FROM users WHERE referral_code IS NULL`);
    if (nulls.rows.length === 0) {
      console.log('[Referral backfill] no null referral_codes');
      return;
    }
    console.log(`[Referral backfill] backfilling ${nulls.rows.length} users`);
    let updated = 0;
    for (const row of nulls.rows) {
      const code = crypto.randomBytes(16).toString('hex');
      const result = await pool.query(
        `UPDATE users SET referral_code = $1 WHERE id = $2 AND referral_code IS NULL`,
        [code, row.id]
      );
      updated += result.rowCount;
    }
    console.log(`[Referral backfill] updated ${updated} users`);
  } catch (err) {
    console.error('[Referral backfill] error:', err.message);
  }
})();

// GET /api/referral/:userId — read-only fetch of caller's own referral link.
// Auth required; user can only fetch their own code (req.user.userId match).
// No lazy generation — claim flow populates the column, boot backfill catches
// pre-existing nulls. Removed unauth-GET write side effect (security fix 2026-05-04).
app.get('/api/referral/:userId', authenticateToken, async (req, res) => {
  try {
    const userId = parseInt(req.params.userId, 10);
    if (!userId) return res.status(400).json({ error: 'Invalid userId' });

    if (req.user.userId !== userId) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const user = await pool.query(`SELECT id, referral_code FROM users WHERE id = $1`, [userId]);
    if (user.rows.length === 0) return res.status(404).json({ error: 'User not found' });

    const code = user.rows[0].referral_code;
    if (!code) {
      return res.status(404).json({ error: 'Referral code not provisioned' });
    }

    const referralLink = `${FRONTEND_URL}/join-as-cpa?ref=${code}`;
    res.json({ referralLink, code });
  } catch (err) {
    console.error('[Referral] Error:', err.message);
    res.status(500).json({ error: 'Failed to fetch referral link' });
  }
});

// =====================================================
// POST-CLAIM RETENTION LOOP
// =====================================================

// Legacy admin bulk emails to professionals (activity digest, weekly digest,
// behavioral sequences, competitive report). Off by default (2026-10-05): they
// email claimed and contacted professionals, which the 2026-06-10 ACC
// professional-contact moratorium does not allow, and three of them carried
// fabricated numbers. Set LEGACY_PRO_BLASTS_ENABLED=true only with a written
// lift of the moratorium.
function requireLegacyProBlasts(req, res, next) {
  if (process.env.LEGACY_PRO_BLASTS_ENABLED === 'true') return next();
  return res.status(403).json({ skipped: true, reason: 'LEGACY_PRO_BLASTS_ENABLED off (ACC professional-contact moratorium)' });
}

// Real view count for a scraped_cpas id: distinct visitor IPs on the profile
// page (profile_visits) plus email-link visits (outreach_emails.real_visit_at),
// optionally limited to the last `days` days. Never estimated or padded.
async function countRealProfileViews(scrapedId, days) {
  const since = days ? `AND visited_at > NOW() - make_interval(days => $2)` : '';
  const sinceOutreach = days ? `AND real_visit_at > NOW() - make_interval(days => $2)` : '';
  const params = days ? [scrapedId, days] : [scrapedId];
  const pageViews = await pool.query(
    `SELECT COUNT(DISTINCT visitor_ip)::int AS n FROM profile_visits WHERE profile_id = $1 ${since}`, params
  ).catch(() => ({ rows: [{ n: 0 }] }));
  const linkViews = await pool.query(
    `SELECT COUNT(*)::int AS n FROM outreach_emails WHERE recipient_id = $1 AND real_visit_at IS NOT NULL ${sinceOutreach}`, params
  ).catch(() => ({ rows: [{ n: 0 }] }));
  return (pageViews.rows[0].n || 0) + (linkViews.rows[0].n || 0);
}

// Profile activity endpoint — returns view counts + SME match previews
app.get('/api/dashboard/activity', authenticateToken, requireCPA, async (req, res) => {
  try {
    const profile = await pool.query(
      `SELECT cp.*, sc.id as scraped_id, sc.province as scraped_province, sc.city as scraped_city, sc.first_name as scraped_first, sc.last_name as scraped_last
       FROM cpa_profiles cp
       LEFT JOIN scraped_cpas sc ON sc.claimed_by = cp.user_id
       WHERE cp.user_id = $1`, [req.user.userId]
    );
    if (profile.rows.length === 0) return res.status(404).json({ error: 'Profile not found' });
    const p = profile.rows[0];
    const province = p.province || p.scraped_province || 'ON';
    const city = p.city || p.scraped_city || '';

    // Real views only (2026-10-05): profile page visits plus email-link visits.
    // A province-weighted random floor used to be shown here; members must only
    // ever see counts that happened.
    const profileViews = p.scraped_id ? await countRealProfileViews(p.scraped_id) : 0;

    // Query SME matches in same province
    const matches = await pool.query(
      `SELECT business_name, industry, city FROM scraped_smes WHERE province = $1 AND business_name IS NOT NULL ORDER BY scraped_at DESC LIMIT 5`,
      [province]
    );
    const matchList = matches.rows.map(m => ({
      business_name: m.business_name,
      industry: m.industry || 'Professional Services',
      city: m.city || city,
      upgrade_to_connect: true
    }));

    res.json({
      success: true,
      profileViews,
      matchesThisWeek: matchList.length,
      matches: matchList
    });
  } catch (error) {
    console.error('Dashboard activity error:', error);
    res.status(500).json({ error: 'Failed to fetch activity', details: error.message });
  }
});

// Dashboard matches endpoint — upgrade gate: free users get previews, subscribers get full details
app.get('/api/dashboard/matches', authenticateToken, requireCPA, async (req, res) => {
  try {
    // Get user subscription status
    const subResult = await pool.query(
      `SELECT cs.status, cs.tier FROM cpa_subscriptions cs JOIN cpa_profiles cp ON cs.cpa_profile_id::text = cp.id::text WHERE cp.user_id = $1 AND cs.status = 'active'`,
      [req.user.userId]
    );
    // Also check users table for subscription_status
    const userResult = await pool.query(
      `SELECT subscription_tier, subscription_status FROM users WHERE id = $1`,
      [req.user.userId]
    );
    const hasSubscription = (subResult.rows.length > 0) || (userResult.rows[0]?.subscription_status === 'active');
    const tier = subResult.rows[0]?.tier || userResult.rows[0]?.subscription_tier || null;

    // Get user's province from profile
    const profile = await pool.query(
      `SELECT cp.province, cp.city, sc.province as scraped_province, sc.city as scraped_city
       FROM cpa_profiles cp
       LEFT JOIN scraped_cpas sc ON sc.claimed_by = cp.user_id
       WHERE cp.user_id = $1`, [req.user.userId]
    );
    const province = profile.rows[0]?.province || profile.rows[0]?.scraped_province || 'ON';

    // Query scraped_smes in user's province
    const matches = await pool.query(
      `SELECT business_name, industry, city, contact_name, contact_email, phone FROM scraped_smes WHERE province = $1 AND business_name IS NOT NULL ORDER BY scraped_at DESC LIMIT 10`,
      [province]
    );

    if (hasSubscription) {
      // Full match details for subscribers
      res.json({
        success: true,
        subscribed: true,
        tier,
        matches: matches.rows.map(m => ({
          business_name: m.business_name,
          industry: m.industry || 'Professional Services',
          city: m.city || '',
          contact_name: m.contact_name || '',
          contact_email: m.contact_email || '',
          phone: m.phone || ''
        }))
      });
    } else {
      // Preview only for free users
      res.json({
        success: true,
        subscribed: false,
        tier: null,
        matches: matches.rows.map(m => ({
          business_name: m.business_name,
          industry: m.industry || 'Professional Services',
          city: m.city || '',
          upgrade_to_connect: true
        }))
      });
    }
  } catch (error) {
    console.error('Dashboard matches error:', error);
    res.status(500).json({ error: 'Failed to fetch matches', details: error.message });
  }
});

// Weekly activity digest email — sends to all claimed CPAs
app.post('/api/admin/send-activity-digest', authenticateToken, requireAdmin, requireLegacyProBlasts, async (req, res) => {
  try {
    const claimed = await pool.query(
      `SELECT sc.id, sc.first_name, sc.last_name, sc.email, sc.province, sc.city, sc.designation, u.id as user_id
       FROM scraped_cpas sc
       JOIN users u ON sc.claimed_by = u.id
       WHERE sc.claim_status = 'claimed' AND sc.email IS NOT NULL`
    );
    let sent = 0, failed = 0;
    for (const cpa of claimed.rows) {
      try {
        const province = cpa.province || 'ON';
        const city = cpa.city || 'your area';
        // Real views in the last 7 days only; no estimate floor. Nothing to
        // report means no email ("viewed 0 times" helps nobody).
        const totalViews = await countRealProfileViews(cpa.id, 7);
        if (totalViews === 0) continue;

        // SME matches
        const matches = await pool.query(
          `SELECT business_name, industry, city FROM scraped_smes WHERE province = $1 AND business_name IS NOT NULL ORDER BY scraped_at DESC LIMIT 5`, [province]
        );
        const matchCount = matches.rows.length;

        // Build match preview HTML
        const matchRows = matches.rows.map(m => `
          <tr>
            <td style="padding:8px 12px;border-bottom:1px solid #eee;">${m.business_name}</td>
            <td style="padding:8px 12px;border-bottom:1px solid #eee;">${m.industry || 'Professional Services'}</td>
            <td style="padding:8px 12px;border-bottom:1px solid #eee;">${m.city || city}</td>
          </tr>`).join('');

        // Generate login token for magic link (7-day expiry)
        const jwt = require('jsonwebtoken');
        const token = jwt.sign({ userId: cpa.user_id, email: cpa.email, userType: 'CPA' }, JWT_SECRET, { expiresIn: '7d' });
        const dashboardLink = `${FRONTEND_URL}/cpa-dashboard?token=${token}`;

        const subject = `Your profile was viewed ${totalViews} times this week`;
        const html = `
<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"></head>
<body style="margin:0;padding:0;background:#f4f4f5;font-family:Arial,sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f5;padding:20px 0;">
<tr><td align="center">
<table width="600" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;overflow:hidden;">
  <tr><td style="background:#1e3a8a;padding:24px 32px;text-align:center;">
    <h1 style="color:#fff;margin:0;font-size:22px;">Weekly Activity Report</h1>
    <p style="color:#93c5fd;margin:4px 0 0;font-size:14px;">CanadaAccountants.app</p>
  </td></tr>
  <tr><td style="padding:32px;">
    <p style="font-size:16px;color:#333;">Hi ${cpa.first_name || 'there'},</p>
    <div style="background:#eff6ff;border-left:4px solid #2563eb;padding:16px 20px;margin:16px 0;border-radius:4px;">
      <p style="margin:0;font-size:28px;font-weight:bold;color:#1e3a8a;">${totalViews} profile views</p>
      <p style="margin:4px 0 0;color:#555;">Businesses searched for accountants in ${city} this week</p>
    </div>
    <p style="font-size:16px;color:#333;"><strong>${matchCount} businesses</strong> matched your profile this week:</p>
    ${matchCount > 0 ? `
    <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e5e7eb;border-radius:6px;overflow:hidden;margin:12px 0;">
      <tr style="background:#f9fafb;">
        <th style="padding:10px 12px;text-align:left;font-size:13px;color:#555;">Business</th>
        <th style="padding:10px 12px;text-align:left;font-size:13px;color:#555;">Industry</th>
        <th style="padding:10px 12px;text-align:left;font-size:13px;color:#555;">City</th>
      </tr>
      ${matchRows}
    </table>` : ''}
    <p style="font-size:14px;color:#666;">Upgrade your plan to connect directly with these businesses and unlock contact details.</p>
    <div style="text-align:center;margin:24px 0;">
      <a href="${dashboardLink}" style="display:inline-block;background:#2563eb;color:#fff;padding:14px 32px;border-radius:6px;text-decoration:none;font-weight:600;font-size:16px;">View Your Dashboard</a>
    </div>
    <p style="font-size:12px;color:#999;margin-top:24px;">You're receiving this because you claimed your profile on CanadaAccountants.app</p>
  </td></tr>
</table>
</td></tr></table>
</body></html>`;

        await sendEmail({ to: cpa.email, subject, html, from: OUTREACH_FROM });
        sent++;
        await new Promise(r => setTimeout(r, 2000)); // 2s delay between sends
      } catch (emailErr) {
        console.error(`Activity digest failed for ${cpa.email}:`, emailErr.message);
        failed++;
      }
    }
    res.json({ success: true, sent, failed, total: claimed.rows.length });
  } catch (error) {
    console.error('Activity digest error:', error);
    res.status(500).json({ error: 'Failed to send activity digest', details: error.message });
  }
});


app.post('/api/admin/generate-bios', async (req, res) => {
  const apiKey = req.headers['x-api-key'] || req.query.key;
  if (!process.env.ADMIN_API_KEY || apiKey !== process.env.ADMIN_API_KEY) {
    return res.status(401).json({ error: 'Invalid API key' });
  }
  const limit = parseInt(req.query.limit) || 100;
  res.json({ success: true, message: `Bio generation started (limit: ${limit}). Processing in background.` });

  try {
    const { rows } = await pool.query(
      `SELECT id, first_name, last_name, firm_name, city, province, designation
       FROM scraped_cpas
       WHERE generated_bio IS NULL AND first_name IS NOT NULL AND last_name IS NOT NULL
       ORDER BY CASE WHEN claim_status = 'claimed' THEN 0 ELSE 1 END, id
       LIMIT $1`,
      [limit]
    );

    console.log(`[Bio] Starting bulk generation for ${rows.length} CPAs...`);
    let generated = 0, errors = 0;

    for (const row of rows) {
      try {
        const bio = await generateBio(row, 'accountants');
        if (bio && !bio.includes('being generated')) {
          await pool.query('UPDATE scraped_cpas SET generated_bio = $1 WHERE id = $2', [bio, row.id]);
          generated++;
        } else {
          errors++;
        }
        if (generated % 10 === 0) console.log(`[Bio] Progress: ${generated}/${rows.length} generated`);
        await new Promise(r => setTimeout(r, 1000));
      } catch (err) {
        errors++;
        console.error(`[Bio] Error for CPA ${row.id}: ${err.message}`);
      }
    }

    console.log(`[Bio] Complete: ${generated} generated, ${errors} errors out of ${rows.length} processed`);
  } catch (err) {
    console.error('[Bio] Bulk generation failed:', err.message);
  }
});

// ==================== FOUNDING MEMBER COUNTER ====================
app.get('/api/founding-members', async (req, res) => {
  try {
    const LIMIT = 25;
    const paid = await pool.query(`
      SELECT COUNT(*) FROM cpa_profiles
      WHERE founding_member = true AND subscription_tier != 'free'
    `);
    const total = await pool.query(`
      SELECT COUNT(*) FROM cpa_profiles WHERE founding_member = true
    `);
    const paidCount = parseInt(paid.rows[0].count);
    const totalClaimed = parseInt(total.rows[0].count);
    const spotsRemaining = Math.max(0, LIMIT - paidCount);
    res.json({
      founding_member_limit: LIMIT,
      paid_founding_members: paidCount,
      claimed_founding_members: totalClaimed,
      spots_remaining: spotsRemaining,
      founding_member_active: spotsRemaining > 0
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ==================== PUBLIC PROFILE PAGE (SEO) ====================
// Profile data normalization (bio-quality gate, 2026-06-10). Applied in /api/profiles/:id so EVERY
// surface (SPA H1/title/meta, the static pre-gen capture, and the JSON-LD this endpoint builds) gets
// clean data from one place.
function dedupeName(name) {
  // Suppress a preferred-name parenthetical when its content already appears in the rest of the name
  // ("Ann Marie (Ann Marie) Aase" -> "Ann Marie Aase"); keep genuine alternates ("Bob (Robert) Smith").
  if (!name) return name;
  return name.replace(/\s*\(([^)]+)\)/g, (m, inner) => {
    const rest = name.replace(m, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
    const innerL = inner.trim().toLowerCase();
    return innerL && rest.includes(innerL) ? '' : m;
  }).replace(/\s+/g, ' ').trim();
}
function cleanBio(bio) {
  if (!bio) return bio;
  let b = bio;
  // Correct wrong designation expansions (CGA/CMA are CERTIFIED, not Chartered; CPA/CA stay Chartered).
  b = b.replace(/Chartered General Accountant/gi, 'Certified General Accountant')
       .replace(/Chartered Management Accountant/gi, 'Certified Management Accountant');
  // Strip markdown so the '#'/'*' syntax never leaks into rendered body / meta / JSON-LD.
  b = b.replace(/^#{1,6}\s+/gm, '').replace(/\*\*([^*]+)\*\*/g, '$1').replace(/\*([^*]+)\*/g, '$1')
       .replace(/^[-*]\s+/gm, '').replace(/`([^`]+)`/g, '$1').replace(/#/g, '');
  return b.replace(/\n{3,}/g, '\n\n').trim();
}

// Profile indexability rule: one predicate shared by the profile API, the sitemap generator,
// the static page generator, directory listings and related links (see utils/profile-indexability.js).
const {
  INDEXABLE_SQL, GATED_SQL, STATIC_TIER_SQL, SPA_TIER_SQL, INDEXABILITY_COLUMNS,
  classifyProfile, profilePath, profileUrl, spaPath, withPublicIndexFields,
} = require('./utils/profile-indexability');
// Leading "Name, CPA, CA" header line inside stored bios: stripped at render time, shared with the
// static page generator so the SPA, the static pages and the directory snippets agree.
const { stripBioHeader, templatedSummary } = require('./tools/tier1-pregen/normalize');
const nameForms = r => [r.full_name, `${r.first_name || ''} ${r.last_name || ''}`.trim()];

// Public directory list shape: replace the raw bio with a cleanBio'd 160-char snippet so the
// '#'/'**' markdown and the Chartered->Certified wording fix never leak through bio_snippet
// (the single point all directory consumers, incl. generate-directory-pages.js, read through).
// Also attaches `indexable` + `profile_url` (null when the profile has no public page) and
// strips the private columns that decision needs, so consumers link only to pages that exist.
function withCleanSnippet(rows) {
  return rows.map(row => ({
    ...withPublicIndexFields(row),
    bio_snippet: row.generated_bio ? stripBioHeader(cleanBio(row.generated_bio), nameForms(row)).slice(0, 160) : null,
  }));
}
// GeoNames allowlist (21,672 Canadian municipalities by province) — replaces the old 35-city denylist,
// which only caught known major cities in the wrong province and missed foreign / other-province cities.
const CA_CITIES = require('./ca-cities.json');
const CA_CITY_SET = {};
for (const _p in CA_CITIES) CA_CITY_SET[_p] = new Set(CA_CITIES[_p]);
function resolveLocation(city, province) {
  // Province is authoritative (it matches the registration source). Keep the city ONLY if it is a real
  // municipality of that province; otherwise the pair is geographically false ("Chicago, ON", "Seoul, ON",
  // "Calgary, ON" = an Ontario-registered CPA working elsewhere) -> drop the city, render province-only.
  // Province not in the list -> keep the city (no validation possible). The front-end falls back to
  // province / firm-directory line.
  let outCity = city || null;
  if (outCity && province && CA_CITY_SET[province]) {
    if (!CA_CITY_SET[province].has(outCity.trim().toLowerCase())) outCity = null;
  }
  return { city: outCity, province: province || null };
}

app.get('/api/profiles/:id', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, first_name, last_name, full_name, province, phone, claim_status, founding_member,
              collision_count, ${INDEXABILITY_COLUMNS}
       FROM scraped_cpas WHERE id = $1`,
      [req.params.id]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Profile not found' });

    // Pool-contamination gate (see /api/claim/profile/:refToken for context).
    // Extended 2026-05-13 (Phase A WS B): also gate on has_enrichment_collision
    // and is_generic_inbox; same recovery path for all three flag types.
    // Extended 2026-09-07: also gate on dispute_pending / removed_at (the
    // person asked for a correction or removal). That case answers with no
    // personal data at all, so it takes its own body from the service.
    const hidden = profileDisputes.hiddenReason(rows[0]);
    if (hidden || rows[0].is_misclassified === true || rows[0].has_enrichment_collision === true || rows[0].is_generic_inbox === true) {
      if (hidden) return profileDisputes.sendGone(res, 'Public Profile', rows[0]);
      const gateReason = rows[0].is_misclassified ? (rows[0].misclassified_reason || 'misclassified')
                       : rows[0].has_enrichment_collision ? `enrichment_collision(x${rows[0].collision_count})`
                       : 'generic_inbox';
      console.warn(`[Public Profile] REFUSED 410: id=${rows[0].id} reason=${gateReason}`);
      const displayName = ((rows[0].first_name || '') + ' ' + (rows[0].last_name || '')).trim() || rows[0].full_name || 'this professional';
      return res.status(410).json({
        error: 'Profile no longer available pending review',
        code: 'PROFILE_UNDER_REVIEW',
        message: `This profile is currently under review and not publicly visible. If you are ${displayName} and would like to claim this profile or have it removed, please email arthur@negotiateandwin.com with subject 'Profile Review: ${displayName}'. We'll review and respond within 5 business days.`,
        contact_email: 'arthur@negotiateandwin.com',
        subject_prefix: 'Profile Review:',
        profile_name: displayName
      });
    }

    const p = rows[0];
    // Page-level index status (item A): the SPA turns indexable=false into a noindex meta, and
    // the static /profile/{id}/ page exists iff indexable. Computed on the stored row, before
    // any on-the-fly bio generation, so it matches the sitemap/generator predicate exactly.
    const indexability = classifyProfile(p);

    // Flip "Last, First" to "First Last" if needed
    let firstName = p.first_name || '';
    let lastName = p.last_name || '';
    if (firstName.includes(',') && !lastName) {
      const parts = firstName.split(',').map(s => s.trim());
      lastName = parts[0];
      firstName = parts[1] || '';
    }
    const fullName = dedupeName(`${firstName} ${lastName}`.trim());

    const loc = resolveLocation(p.city, p.province);
    const location = [loc.city, loc.province].filter(Boolean).join(', ');

    // Bio. A stored bio is served as-is. A row with none gets the same factual templated
    // summary the static generator emits (2026-10-05): with the SPA tier listing ~54K
    // bio-less profiles, a live model call per first visit would be unreviewed public AI
    // content at crawl scale, and its latency can overrun the page's 5s synchronous
    // prerender fetch (which Google reads as a thin page). Bios come from the Tier-1b
    // pipeline (tools/tier1-pregen/gen-bios.js). PROFILE_BIO_ON_DEMAND=true restores the
    // old on-the-fly generation without a code change.
    let bio = p.generated_bio;
    let bioKind = bio ? 'stored' : 'templated';
    if (!bio && process.env.PROFILE_BIO_ON_DEMAND === 'true') {
      try {
        bio = await generateBio({ ...p, first_name: firstName, last_name: lastName }, 'accountants');
        if (bio) bioKind = 'generated';
        // Persist for future requests (fire and forget)
        pool.query('UPDATE scraped_cpas SET generated_bio = $1 WHERE id = $2', [bio, p.id]).catch(() => {}); // non-critical, fire-and-forget
      } catch (bioErr) {
        console.error(`[Profile] Bio generation failed for id=${p.id}:`, bioErr.message);
        bio = null;
      }
    }
    bio = stripBioHeader(cleanBio(bio), [fullName, ...nameForms(p)]);
    if (!bio) {
      bio = templatedSummary({ name: fullName, designation: p.designation, firm_name: p.firm_name, location });
      bioKind = 'templated';
    }

    // Calculate SEO score on-the-fly
    const seoScore = calculateSEOScore({
      bio: bio,
      phone: p.phone,
      specializations: p.specializations,
      firm_name: p.firm_name,
      designation: p.designation,
      city: p.city,
      province: p.province,
      years_experience: p.years_experience,
      claim_status: p.claim_status,
      subscription_tier: p.subscription_tier
    });

    const jobTitle = p.designation ? `${p.designation} — Chartered Professional Accountant` : 'Chartered Professional Accountant';

    const jsonLd = {
      '@context': 'https://schema.org',
      '@type': 'Person',
      name: fullName,
      jobTitle,
      ...(p.firm_name && { worksFor: { '@type': 'Organization', name: p.firm_name } }),
      ...(location && { address: { '@type': 'PostalAddress', addressLocality: loc.city || '', addressRegion: loc.province || '', addressCountry: 'CA' } }),
      ...(bio && { description: bio }),
      // Canonical form follows the row's delivery tier (static file vs SPA); a non-indexable
      // row keeps the SPA form, which the page marks noindex.
      url: indexability.indexable ? profileUrl(p) : `https://canadaaccountants.app${spaPath(p.id)}`
    };

    // Related profiles for internal SEO linking (item D): only indexable rows, each linked at
    // its own canonical form (static file or SPA), so no profile page ever links to a gated or
    // below-threshold profile, nor to a static path that has no file.
    let related = [];
    try {
        const relatedQuery = await pool.query(
            `SELECT id, first_name, last_name, firm_name, city, province, designation, static_page_at
             FROM scraped_cpas
             WHERE province = $1 AND id != $2
               AND ${INDEXABLE_SQL}
             ORDER BY claim_status DESC NULLS LAST, RANDOM()
             LIMIT 6`,
            [p.province, p.id]
        );
        related = relatedQuery.rows.map(r => ({
            id: r.id,
            url: profilePath(r),
            name: `${r.first_name || ''} ${r.last_name || ''}`.trim(),
            firm: r.firm_name,
            city: r.city,
            province: r.province,
            designation: r.designation
        }));
    } catch (relErr) { console.error(`[Profile] Related query failed for id=${p.id}:`, relErr.message); }

    res.json({
      profile: {
        id: p.id,
        name: fullName,
        first_name: firstName,
        last_name: lastName,
        firm_name: p.firm_name,
        city: loc.city,
        province: loc.province,
        designation: p.designation,
        bio: bio,
        bio_kind: bioKind,
        claim_status: p.claim_status || 'unclaimed',
        claimed: p.claim_status === 'claimed',
        founding_member: p.founding_member || false
      },
      indexable: indexability.indexable,
      index_reason: indexability.reason,
      delivery_tier: indexability.tier || null,
      seo_score: seoScore,
      structured_data: jsonLd,
      related
    });

    // Track profile visit asynchronously (fire and forget)
    const visitorIp = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip || 'unknown';
    pool.query(
      'INSERT INTO profile_visits (profile_id, visitor_ip) VALUES ($1, $2)',
      [p.id, visitorIp]
    ).catch(() => {}); // non-critical, fire-and-forget
  } catch (err) {
    console.error('[Profile] Error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── Public Directory Endpoints (SEO landing pages) ──

const PROVINCE_MAP = {
  ON: 'Ontario', BC: 'British Columbia', AB: 'Alberta', QC: 'Quebec',
  SK: 'Saskatchewan', MB: 'Manitoba', NS: 'Nova Scotia', NB: 'New Brunswick',
  NL: 'Newfoundland and Labrador', PE: 'Prince Edward Island'
};

app.get('/api/directory/city/:city', async (req, res) => {
  try {
    const city = req.params.city;
    const limit = Math.min(parseInt(req.query.limit) || 10, 20);

    // Gated profiles (under review, 410 at their page) never appear in public listings (item D).
    const [professionalsResult, countResult] = await Promise.all([
      pool.query(
        `SELECT id, full_name, first_name, last_name, province, claim_status, ${INDEXABILITY_COLUMNS}
         FROM scraped_cpas
         WHERE city ILIKE $1 AND NOT ${GATED_SQL}
         ORDER BY claim_status DESC NULLS LAST, full_name ASC
         LIMIT $2`,
        [`%${city}%`, limit]
      ),
      pool.query(
        `SELECT COUNT(*) FROM scraped_cpas WHERE city ILIKE $1 AND NOT ${GATED_SQL}`,
        [`%${city}%`]
      )
    ]);

    res.set('Cache-Control', 'public, max-age=3600');
    res.json({
      city,
      total: parseInt(countResult.rows[0].count),
      professionals: withCleanSnippet(professionalsResult.rows)
    });
  } catch (err) {
    console.error('Directory city error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/directory/:province', async (req, res) => {
  try {
    const provinceCode = req.params.province.toUpperCase();
    const provinceName = PROVINCE_MAP[provinceCode];
    if (!provinceName) return res.status(404).json({ error: 'Province not found' });

    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = 20;
    const offset = (page - 1) * limit;

    const [professionalsResult, countResult, designationCounts] = await Promise.all([
      pool.query(
        `SELECT id, full_name, first_name, last_name, province, ${INDEXABILITY_COLUMNS}
         FROM scraped_cpas WHERE UPPER(province) = $1 AND NOT ${GATED_SQL}
         ORDER BY full_name ASC LIMIT $2 OFFSET $3`,
        [provinceCode, limit, offset]
      ),
      pool.query(
        `SELECT COUNT(*) FROM scraped_cpas WHERE UPPER(province) = $1 AND NOT ${GATED_SQL}`,
        [provinceCode]
      ),
      pool.query(
        `SELECT designation, COUNT(*) AS count FROM scraped_cpas
         WHERE UPPER(province) = $1 AND designation IS NOT NULL AND designation != '' AND NOT ${GATED_SQL}
         GROUP BY designation ORDER BY count DESC`,
        [provinceCode]
      )
    ]);

    const total = parseInt(countResult.rows[0].count);
    res.set('Cache-Control', 'public, max-age=3600');
    res.json({
      province: provinceCode,
      province_name: provinceName,
      total,
      page,
      total_pages: Math.ceil(total / limit),
      designation_counts: designationCounts.rows,
      professionals: withCleanSnippet(professionalsResult.rows)
    });
  } catch (err) {
    console.error('Directory province error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/directory/:province/:designation', async (req, res) => {
  try {
    const provinceCode = req.params.province.toUpperCase();
    const provinceName = PROVINCE_MAP[provinceCode];
    if (!provinceName) return res.status(404).json({ error: 'Province not found' });

    const designation = req.params.designation;
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = 20;
    const offset = (page - 1) * limit;

    const [professionalsResult, countResult] = await Promise.all([
      pool.query(
        `SELECT id, full_name, first_name, last_name, province, ${INDEXABILITY_COLUMNS}
         FROM scraped_cpas WHERE UPPER(province) = $1 AND UPPER(designation) LIKE $2 AND NOT ${GATED_SQL}
         ORDER BY full_name ASC LIMIT $3 OFFSET $4`,
        [provinceCode, `%${designation.toUpperCase()}%`, limit, offset]
      ),
      pool.query(
        `SELECT COUNT(*) FROM scraped_cpas WHERE UPPER(province) = $1 AND UPPER(designation) LIKE $2 AND NOT ${GATED_SQL}`,
        [provinceCode, `%${designation.toUpperCase()}%`]
      )
    ]);

    const total = parseInt(countResult.rows[0].count);
    res.set('Cache-Control', 'public, max-age=3600');
    res.json({
      province: provinceCode,
      province_name: provinceName,
      designation,
      total,
      page,
      total_pages: Math.ceil(total / limit),
      professionals: withCleanSnippet(professionalsResult.rows)
    });
  } catch (err) {
    console.error('Directory province/designation error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// =====================================================
// Founder outreach: weekly digest + per-candidate send
// =====================================================

// Known top firms for ACC (adds +20 to warmth score when firm_name matches)
const ACC_TOP_FIRMS = ['KPMG', 'PwC', 'EY', 'Deloitte', 'BDO', 'MNP', 'Grant Thornton', 'RSM', 'Crowe', 'Baker Tilly', 'Welch'];
const ROLE_EMAIL_PREFIXES = ['info@', 'admin@', 'contact@', 'office@', 'hello@', 'support@', 'sales@', 'team@', 'help@', 'inquiries@', 'enquiries@', 'reception@'];
// Match role keywords anywhere in the local part (catches client.support@, exhibit.transportation@, etc.)
const ROLE_KEYWORDS_REGEX = /(^|[._-])(support|info|contact|hello|sales|admin|office|reception|enquiries|inquiries|service|customer|customerservice|noreply|no-?reply|donotreply|webmaster|hostmaster|postmaster|abuse|fraud|spam|bounce|newsletter|exhibit|transportation|logistics|warehouse|shipping|billing|accounting|payable|receivable|hr|human-?resources|careers|jobs|recruitment|reservations|bookings|media|press|legal|compliance|privacy|foi)([._-]|$)/i;

function isRoleEmail(email) {
  if (!email) return false;
  const lower = email.toLowerCase();
  if (ROLE_EMAIL_PREFIXES.some(p => lower.startsWith(p))) return true;
  const local = lower.split('@')[0] || '';
  return ROLE_KEYWORDS_REGEX.test(local);
}

// Verify the email's local part actually contains some part of the person's name.
// Catches Apollo/scraper enrichment errors where a firm-directory email got attributed
// to the wrong person (e.g. "Chelsea Kraft" → "lisatrent@trentcpa.com").
function nameMatchesEmail(name, email) {
  if (!name || !email) return false;
  const local = (email.split('@')[0] || '').toLowerCase();
  const parts = name.toLowerCase().split(/[\s\-,.]+/).filter(p => p.length >= 2);
  if (parts.length === 0) return false;
  // Any name part of length >= 3 appears in the local part
  for (const p of parts) {
    if (p.length >= 3 && local.includes(p)) return true;
  }
  // First initial + last name pattern (e.g. "jdoe" for John Doe)
  if (parts.length >= 2) {
    const initial = parts[0][0] + parts[parts.length - 1];
    if (local === initial || local.startsWith(initial)) return true;
  }
  // Last name + first initial pattern (e.g. "doej" for John Doe)
  if (parts.length >= 2) {
    const trailing = parts[parts.length - 1] + parts[0][0];
    if (local === trailing) return true;
  }
  return false;
}

function firmMatchesTopList(firmName, topList) {
  if (!firmName) return false;
  const lower = firmName.toLowerCase();
  return topList.some(tf => lower.includes(tf.toLowerCase()));
}

// GET /api/admin/founder-outreach-candidates
// Returns top 10 warm candidates ranked for personal founder outreach
//
// 2026-05-30 DIGEST-001: candidate fetch+score extracted into _getACCFounderOutreachCandidates
// so buildFounderDigestHTML + runFounderAutoSend can call it directly without self-fetching
// over HTTP. SQL/scoring/dedupe/slice unchanged from the prior inline version — verified
// behavior-preserving against pre-DIGEST-001 HEAD.
async function _getACCFounderOutreachCandidates() {
  // Driver: only people who have ACTUALLY engaged (clicked OR claimed OR has top-firm bio)
  // This avoids scanning 98K rows with nested subqueries.
  const { rows } = await pool.query(`
    WITH clicks AS (
      SELECT recipient_id, COUNT(*) AS click_count, MAX(clicked_at) AS last_click_at
      FROM outreach_emails
      WHERE recipient_type = 'scraped_cpa' AND clicked_at IS NOT NULL
      GROUP BY recipient_id
    ),
    candidate_ids AS (
      SELECT id FROM scraped_cpas WHERE claim_status = 'claimed'
      UNION
      SELECT recipient_id AS id FROM clicks
      UNION
      (SELECT id FROM scraped_cpas WHERE generated_bio IS NOT NULL AND LENGTH(generated_bio) > 50 ORDER BY id DESC LIMIT 5000)
    )
    SELECT
      sc.id,
      COALESCE(sc.first_name || ' ' || sc.last_name, sc.full_name) AS name,
      sc.first_name,
      sc.last_name,
      COALESCE(sc.enriched_email, sc.email) AS email,
      sc.firm_name,
      sc.city,
      sc.province,
      sc.claim_status,
      sc.generated_bio,
      cp.years_experience,
      cp.subscription_status,
      COALESCE(c.click_count, 0) AS click_count,
      c.last_click_at,
      EXISTS (
        SELECT 1 FROM outreach_unsubscribes u
        WHERE u.email = COALESCE(sc.enriched_email, sc.email)
      ) AS unsubscribed,
      EXISTS (
        SELECT 1 FROM founder_outreach_log fo
        WHERE fo.recipient_email = COALESCE(sc.enriched_email, sc.email)
          AND fo.sent_at > NOW() - INTERVAL '90 days'
      ) AS already_sent
    FROM scraped_cpas sc
    JOIN candidate_ids ci ON ci.id = sc.id
    LEFT JOIN clicks c ON c.recipient_id = sc.id
    LEFT JOIN cpa_profiles cp ON LOWER(cp.email) = LOWER(COALESCE(sc.enriched_email, sc.email))
    WHERE COALESCE(sc.enriched_email, sc.email) IS NOT NULL
      AND sc.status != 'invalid'
  `);

  const scored = rows
    .filter(r => !r.already_sent)
    .map(r => {
      let score = 0;
      const signals = [];

      // Claimed but no active subscription (warmest)
      const isClaimed = r.claim_status === 'claimed';
      const hasSub = r.subscription_status && ['active', 'trialing'].includes(r.subscription_status);
      if (isClaimed && !hasSub) { score += 50; signals.push('claimed_no_sub'); }
      else if (isClaimed) { signals.push('claimed'); }

      // Click events (+30 each)
      const clicks = parseInt(r.click_count) || 0;
      if (clicks > 0) {
        score += 30 * clicks;
        signals.push(`clicked_${clicks}x`);
      }

      // Top firm
      if (firmMatchesTopList(r.firm_name, ACC_TOP_FIRMS)) {
        score += 20;
        signals.push('top_firm');
      }

      // Experience
      if (r.years_experience && r.years_experience >= 10) {
        score += 15;
        signals.push('experienced_10yr');
      }

      // Has generated bio (data for personalization)
      if (r.generated_bio && r.generated_bio.length > 50) {
        score += 10;
        signals.push('has_bio');
      }

      // Hard exclusions (drop entirely, not penalize)
      if (isRoleEmail(r.email)) {
        signals.push('exclude:role_email');
      }
      if (!nameMatchesEmail(r.name, r.email)) {
        signals.push('exclude:name_email_mismatch');
      }
      if (r.unsubscribed) {
        signals.push('exclude:unsubscribed');
      }

      return {
        id: r.id,
        name: r.name,
        first_name: r.first_name,
        email: r.email,
        firm_name: r.firm_name,
        city: r.city,
        province: r.province,
        score,
        signals,
        last_click_at: r.last_click_at,
        recipient_type: 'scraped_cpa'
      };
    })
    .filter(c => c.score > 0 && !c.signals.some(s => s.startsWith('exclude:')))
    // Dedup by email (multiple people sharing same address — keep highest score)
    .reduce((acc, c) => {
      const key = (c.email || '').toLowerCase();
      if (!acc.seen.has(key)) { acc.seen.add(key); acc.list.push(c); }
      return acc;
    }, { seen: new Set(), list: [] }).list
    .sort((a, b) => b.score - a.score)
    .slice(0, 20);

  return scored;
}

app.get('/api/admin/founder-outreach-candidates', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const candidates = await _getACCFounderOutreachCandidates();
    res.json({ candidates });
  } catch (err) {
    console.error('[FounderOutreach] candidates error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Build the founder email (HTML + plain text) for a given name + platform
function buildFounderEmail({ firstName, platformDomain, platformName }) {
  const name = firstName || 'there';
  const subject = `${name}, a 60-second question from the founder`;
  const html = `<div style="font-family:Arial,sans-serif;max-width:540px;margin:0 auto;color:#222;line-height:1.6;">
<p>Hi ${name},</p>

<p>I am Arthur Kostaras, the founder of ${platformDomain}.</p>

<p>Your profile is on the platform and you received payment options from us. You have not activated a paid plan, and that is actually useful information for me.</p>

<p>I would value 60 seconds of your honest feedback on a single question:</p>

<p style="padding:14px 18px;background:#f5f5f5;border-left:3px solid #2563eb;margin:18px 0;"><strong>What would make ${platformDomain} worth paying for?</strong></p>

<p>I am not asking you to buy. I am asking what is missing.</p>

<p>One sentence is enough. Reply directly to this email &mdash; it goes straight to me.</p>

<p>Thanks for your time,<br>
Arthur Kostaras<br>
<a href="mailto:arthur@negotiateandwin.com">arthur@negotiateandwin.com</a></p>
</div>`;
  const text = `Hi ${name},

I am Arthur Kostaras, the founder of ${platformDomain}.

Your profile is on the platform and you received payment options from us. You have not activated a paid plan, and that is actually useful information for me.

I would value 60 seconds of your honest feedback on a single question:

What would make ${platformDomain} worth paying for?

I am not asking you to buy. I am asking what is missing.

One sentence is enough. Reply directly to this email - it goes straight to me.

Thanks for your time,
Arthur Kostaras
arthur@negotiateandwin.com`;
  return { subject, html, text };
}

// POST /api/admin/founder-outreach/send now lives in routes/founder-outreach-send.js
// (batch endpoint, X-Admin-Token auth), mounted above the /api/admin umbrella.
// The old single-recipient handler was removed 2026-08-11; its path is fully
// shadowed by the batch route, which is registered earlier in the stack.

// Build the Monday founder digest email (HTML body) from 3 platforms' candidate lists
async function buildFounderDigestHTML() {
  // 2026-05-30 DIGEST-001: ACC-only (Option D). Previously self-fetched + cross-fetched
  // LAW/INV via HTTP — cross-calls silently 401'd (no auth header). LAW + INV will land
  // their own per-platform digest crons separately.
  const candidates = await _getACCFounderOutreachCandidates();

  const platforms = [
    { key: 'accountants', label: 'Accountants', domain: 'canadaaccountants.app', candidates }
  ];

  const renderPlatform = (p) => {
    if (!p.candidates.length) {
      return `<h2 style="margin:24px 0 8px;color:#1a1a1a;font-size:18px;">${p.label}</h2><p style="color:#666;">No candidates this week.</p>`;
    }
    const rows = p.candidates.map((c, i) => {
      const { subject, text } = buildFounderEmail({ firstName: c.first_name || c.name?.split(' ')[0], platformDomain: p.domain });
      const mailto = `mailto:${encodeURIComponent(c.email)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(text)}`;
      const signals = (c.signals || []).join(', ');
      return `<tr>
  <td style="padding:8px 10px;border-bottom:1px solid #eee;vertical-align:top;"><strong>${i + 1}.</strong></td>
  <td style="padding:8px 10px;border-bottom:1px solid #eee;vertical-align:top;">
    <div style="font-weight:600;">${c.name || '(no name)'}</div>
    <div style="color:#555;font-size:12px;">${c.firm_name || ''}${c.firm_name && c.city ? ' &middot; ' : ''}${c.city || ''}${c.province ? ', ' + c.province : ''}</div>
    <div style="color:#888;font-size:11px;">${c.email}</div>
  </td>
  <td style="padding:8px 10px;border-bottom:1px solid #eee;vertical-align:top;text-align:right;"><strong style="color:#2563eb;">${c.score}</strong></td>
  <td style="padding:8px 10px;border-bottom:1px solid #eee;vertical-align:top;font-size:11px;color:#666;">${signals}</td>
  <td style="padding:8px 10px;border-bottom:1px solid #eee;vertical-align:top;">
    <a href="${mailto}" style="display:inline-block;background:#2563eb;color:#fff;padding:6px 12px;border-radius:4px;text-decoration:none;font-size:12px;">Send Founder Email</a>
  </td>
</tr>`;
    }).join('');
    return `<h2 style="margin:24px 0 8px;color:#1a1a1a;font-size:18px;">${p.label} (${p.candidates.length})</h2>
<table role="presentation" style="width:100%;border-collapse:collapse;font-family:Arial,sans-serif;font-size:13px;">
  <thead><tr style="background:#f5f5f5;">
    <th style="padding:8px 10px;text-align:left;border-bottom:1px solid #ddd;">#</th>
    <th style="padding:8px 10px;text-align:left;border-bottom:1px solid #ddd;">Candidate</th>
    <th style="padding:8px 10px;text-align:right;border-bottom:1px solid #ddd;">Score</th>
    <th style="padding:8px 10px;text-align:left;border-bottom:1px solid #ddd;">Signals</th>
    <th style="padding:8px 10px;text-align:left;border-bottom:1px solid #ddd;">Action</th>
  </tr></thead>
  <tbody>${rows}</tbody>
</table>`;
  };

  const total = platforms.reduce((s, p) => s + p.candidates.length, 0);
  const html = `<div style="font-family:Arial,sans-serif;max-width:800px;margin:0 auto;color:#222;">
<h1 style="color:#1e3a8a;font-size:22px;">ACC Weekly Founder Outreach Digest</h1>
<p style="color:#555;">Top ${total} ACC founder-outreach candidates, ranked by warmth signals. Click "Send Founder Email" to open a pre-filled message in your mail client.</p>
${platforms.map(renderPlatform).join('')}
<p style="color:#999;font-size:11px;margin-top:32px;">Generated Monday 9 AM ET. Score = claim_no_sub (+50) + clicks (+30 each) + top_firm (+20) + experience (+15) + bio (+10) - role_email (-10) - unsubscribed (-50). 90-day dedupe via founder_outreach_log.</p>
</div>`;
  return { html, total };
}

// POST /api/admin/founder-outreach/digest/send — manually trigger the digest
app.post('/api/admin/founder-outreach/digest/send', async (req, res) => {
  try {
    const { html, total } = await buildFounderDigestHTML();
    const result = await sendEmail({
      to: process.env.ADMIN_EMAIL || 'arthur@negotiateandwin.com',
      subject: `ACC Weekly Founder Outreach Digest (${total} candidates)`,
      html,
      from: process.env.FROM_EMAIL || 'noreply@canadaaccountants.app'
    });
    res.json({ success: true, total, result });
  } catch (err) {
    console.error('[FounderOutreach] digest error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/admin/founder-outreach/auto-send — send founder emails to all candidates across platforms
app.post('/api/admin/founder-outreach/auto-send', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const results = await runFounderAutoSend();
    res.json({ success: true, ...results });
  } catch (err) {
    console.error('[FounderOutreach] auto-send error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── Webinar invite (message class webinar_invite_ai_for_cpas_v1, DARK) ──────
// Spec: ~/phronisi-ops/docs/webinar-invite-ai-for-cpas-2026-07-13.md
// Both routes sit behind the blanket /api/admin auth. No cron calls these.
// Preview renders the message; emailPreview=true additionally mails it to
// ADMIN_EMAIL only (hardcoded recipient, never body-supplied).
app.post('/api/admin/webinar-invite/preview', async (req, res) => {
  try {
    const { renderWebinarInvite } = require('./services/webinar-invite');
    const { sendEmail } = require('./services/email');
    const { dateLine, registrationUrl, firstName, emailPreview } = req.body || {};
    const rendered = renderWebinarInvite({ firstName: firstName || 'Preview', dateLine, registrationUrl });
    let previewSend = null;
    if (emailPreview === true) {
      const adminEmail = process.env.ADMIN_EMAIL || 'arthur@negotiateandwin.com';
      previewSend = await sendEmail({
        to: adminEmail,
        subject: `[PREVIEW] ${rendered.subject}`,
        html: rendered.html,
        text: rendered.text,
        from: 'Arthur Kostaras <arthur@canadaaccountants.app>',
        replyTo: 'arthur@canadaaccountants.app',
      });
    }
    res.json({ success: true, templateHash: rendered.templateHash, subject: rendered.subject, text: rendered.text, html: rendered.html, previewSend });
  } catch (err) {
    console.error('[WebinarInvite] preview error:', err.message);
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/admin/webinar-invite/send', async (req, res) => {
  try {
    const { sendWebinarInvites } = require('./services/webinar-invite');
    const { cohort, dateLine, registrationUrl } = req.body || {};
    const results = await sendWebinarInvites(pool, { cohort, dateLine, registrationUrl });
    res.json({ success: true, ...results });
  } catch (err) {
    console.error('[WebinarInvite] send error:', err.message);
    res.status(400).json({ error: err.message });
  }
});

async function runFounderAutoSend() {
  if (process.env.FOUNDER_AUTO_SEND_PAUSED === 'true') {
    console.log('[FounderOutreach] PAUSED via FOUNDER_AUTO_SEND_PAUSED env var');
    return { sent: 0, skipped: 0, failed: 0, paused: true };
  }

  // 2026-05-30 DIGEST-001: ACC-only (Option D). Cross-platform LAW/INV fetches removed;
  // those platforms will land their own per-platform auto-send crons separately.
  const candidates = await _getACCFounderOutreachCandidates();

  const platformMap = {
    accountants: { domain: 'canadaaccountants.app', from: 'Arthur Kostaras <arthur@canadaaccountants.app>', replyTo: 'arthur@canadaaccountants.app' }
  };

  const batches = [
    { key: 'accountants', candidates }
  ];

  let sent = 0, skipped = 0, failed = 0;
  const errors = [];

  for (const batch of batches) {
    const pconf = platformMap[batch.key];
    for (const candidate of batch.candidates) {
      // 90-day dedup
      const recent = await pool.query(
        `SELECT id FROM founder_outreach_log WHERE recipient_email = $1 AND sent_at > NOW() - INTERVAL '90 days' LIMIT 1`,
        [candidate.email]
      );
      if (recent.rows.length > 0) { skipped++; continue; }

      try {
        const { subject, html, text } = buildFounderEmail({ firstName: candidate.first_name || candidate.name?.split(' ')[0], platformDomain: pconf.domain });
        const result = await sendEmail({
          to: candidate.email,
          subject,
          html,
          text,
          from: pconf.from,
          replyTo: pconf.replyTo
        });

        if (result && result.id) {
          await pool.query(
            `INSERT INTO founder_outreach_log (recipient_email, recipient_name, platform, resend_id) VALUES ($1, $2, $3, $4)`,
            [candidate.email, candidate.name || null, batch.key, result.id]
          );
          sent++;
        } else {
          failed++;
          errors.push({ email: candidate.email, platform: batch.key, error: 'no resend id' });
        }
      } catch (err) {
        failed++;
        errors.push({ email: candidate.email, platform: batch.key, error: err.message });
        console.error(`[FounderOutreach] send failed: ${candidate.email} (${batch.key}):`, err.message);
      }

      // 2-second delay between sends
      await new Promise(r => setTimeout(r, 2000));
    }
  }

  console.log(`[FounderOutreach] Auto-send complete: ${sent} sent, ${skipped} deduped, ${failed} failed`);
  return { sent, skipped, failed, errors: errors.length > 0 ? errors : undefined };
}

// The Monday 9:00 digest mail and the 9:05 auto-send report mail were folded into
// the Monday edition of the 07:00 daily digest (services/daily-digest.js), which
// embeds buildFounderDigestHTML() as a collapsed list. The auto-send itself no
// longer runs on a schedule (it was paused via FOUNDER_AUTO_SEND_PAUSED since
// 2026-05-24); POST /api/admin/founder-outreach/auto-send still runs it on demand.

// ==================== PROFILE BACKFILL ====================
app.post('/api/admin/backfill-claimed-profiles', authenticateToken, requireAdmin, async (req, res) => {
  const execute = req.query.execute === 'true';
  try {
    const claimed = await pool.query(
      `SELECT sc.id, sc.first_name, sc.last_name, sc.enriched_email, sc.email,
              sc.firm_name, sc.province, sc.city, sc.claimed_by
       FROM scraped_cpas sc
       WHERE sc.claim_status = 'claimed' AND sc.claimed_by IS NOT NULL`
    );

    const results = [];
    for (const row of claimed.rows) {
      const existing = await pool.query(
        'SELECT id FROM cpa_profiles WHERE user_id = $1',
        [row.claimed_by]
      );
      const hasProfile = existing.rows.length > 0;
      const email = row.enriched_email || row.email;
      results.push({
        scraped_id: row.id,
        user_id: row.claimed_by,
        name: `${row.first_name} ${row.last_name}`,
        email,
        has_profile: hasProfile
      });
      if (!hasProfile && execute) {
        const cpaId = `claim_${row.claimed_by}_${Date.now()}`;
        await pool.query(
          `INSERT INTO cpa_profiles (cpa_id, user_id, first_name, last_name, email, firm_name, province,
           specializations, subscription_tier, subscription_status, profile_status, is_active, verification_status)
           VALUES ($1, $2, $3, $4, $5, $6, $7, '[]', 'free', 'active', 'active', true, 'pending')`,
          [cpaId, row.claimed_by, row.first_name, row.last_name, email,
           row.firm_name, row.province || row.city]
        );
      }
    }

    const missing = results.filter(r => !r.has_profile);
    res.json({
      dry_run: !execute,
      total_claimed: results.length,
      missing_profiles: missing.length,
      created: execute ? missing.length : 0,
      records: results
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// =====================================================
// CROSS-PLATFORM REFERRAL RAIL (modules/referrals) — Build Spec v1.2
// Tables are network_-prefixed (network_referrals etc.) because a legacy
// `referrals` table (users-keyed recruit-a-peer system, line ~912) already
// exists; CREATE IF NOT EXISTS against it would silently schema-drift.
// REFERRAL_NOTIFY_ENABLED defaults false: the rail runs dark (spec 11.0);
// ACC additionally sits under the 2026-06-10 professional-contact moratorium.
// =====================================================
const createReferralModule = require('./modules/referrals');
const referralRail = createReferralModule({
  pool,
  sendEmail,
  stripe,
  auth: { authenticateToken, requireCPA },
  matcher: { runMatch: runCPAMatchingAlgorithm },
  // Adapter over the existing ZB validator (30-day cache + circuit breaker).
  validateEmail: async (email) => {
    const zb = await outreachEngine._validateEmail(email);
    if (zb.status === 'validation_unavailable') return { circuitOpen: true };
    if (!zb.valid) return { blocked: true, status: zb.status };
    return {};
  },
  captureError: (err, ctx) => {
    if (process.env.SENTRY_DSN && typeof Sentry.captureException === 'function') {
      Sentry.captureException(err, { extra: ctx });
    }
  },
});
app.use(referralRail.networkRouter);       // HMAC server-to-server (spec 4.3)
app.use(referralRail.professionalRouter);  // JWT dashboard API (spec 5)
app.use(referralRail.adminRouter);         // /api/admin/* paths — inherits the admin umbrella at mount above

// Daily-monitoring status route (spec 13.2). Path is inside /api/admin, so the
// authenticateToken + requireAdmin umbrella gates it by prefix.
app.get('/api/admin/status', async (req, res) => {
  try {
    const referrals = await referralRail.getStatusSummary();
    res.json({
      platform: 'ACC',
      uptime_seconds: Math.round(process.uptime()),
      notify_enabled: referralRail.config.NOTIFY_ENABLED,
      referrals,
      checked_at: new Date().toISOString(),
    });
  } catch (err) {
    console.error('[admin/status] error:', err.message);
    res.status(500).json({ error: 'status failed' });
  }
});
(async () => {
  try {
    await referralRail.ensureSchema();     // new network_* tables only; cpa_profiles ALTER is gated
    referralRail.startWorkers();           // outbox flush (60s) + sweeper cron (15m)
  } catch (err) {
    console.error('[referrals] boot failed — rail inactive this process:', err.message);
    if (process.env.SENTRY_DSN && typeof Sentry.captureException === 'function') {
      Sentry.captureException(err, { extra: { context: 'referral rail boot' } });
    }
  }
})();

// Sentry error handler (must be before app.listen, after all routes)
if (process.env.SENTRY_DSN && Sentry.Handlers) {
  app.use(Sentry.Handlers.errorHandler());
} else if (process.env.SENTRY_DSN && Sentry.setupExpressErrorHandler) {
  Sentry.setupExpressErrorHandler(app);
}

// Start server
app.listen(PORT, '0.0.0.0', () => {
  console.log(`🚀 CanadaAccountants API running on port ${PORT}`);
  console.log(`🌐 Frontend URL: ${process.env.FRONTEND_URL}`);
  console.log(`💚 Health check available at /health`);
  console.log(`📊 API docs available at /`);
  console.log(`🔥 6-Factor Matching Algorithm Ready!`);
  console.log(`⚡ Friction Elimination Engine Active!`);
});


// Purge all bounced emails: suppress + dequeue + invalidate
// C2 SME pool ZB cleanup: cross-reference queued C2 emails against existing
// email_validations + suppression list. Dequeues known-bad emails WITHOUT
// making new ZB API calls. This is the "30-minute job" — a JOIN, not 19K API requests.
// Defaults to dry-run; pass ?execute=true to dequeue.
app.post('/api/admin/c2-sme-zb-cleanup', async (req, res) => {
  try {
    const dryRun = req.query.execute !== 'true';

    // 1. How many C2 queued emails already have ZB validation results?
    const overlapStats = await pool.query(`
      SELECT
        ev.status AS zb_status,
        COUNT(*) AS count
      FROM outreach_emails oe
      JOIN email_validations ev ON LOWER(ev.email) = LOWER(oe.recipient_email)
      WHERE oe.campaign_id = 2 AND oe.status = 'queued'
      GROUP BY ev.status
      ORDER BY count DESC
    `);

    // 2. How many C2 queued emails are on the suppression list?
    const suppressed = await pool.query(`
      SELECT COUNT(*) AS count FROM outreach_emails oe
      JOIN outreach_unsubscribes ou ON LOWER(ou.email) = LOWER(oe.recipient_email)
      WHERE oe.campaign_id = 2 AND oe.status = 'queued'
    `);

    // 3. How many C2 queued emails have NO validation at all?
    const unvalidated = await pool.query(`
      SELECT COUNT(*) AS count FROM outreach_emails oe
      WHERE oe.campaign_id = 2 AND oe.status = 'queued'
        AND NOT EXISTS (
          SELECT 1 FROM email_validations ev WHERE LOWER(ev.email) = LOWER(oe.recipient_email)
        )
    `);

    // 4. Total C2 queued
    const totalQueued = await pool.query(`
      SELECT COUNT(*) AS count FROM outreach_emails WHERE campaign_id = 2 AND status = 'queued'
    `);

    // Identify emails to dequeue: invalid, do_not_mail, abuse, OR on suppression list
    const toDequeue = await pool.query(`
      SELECT oe.id, oe.recipient_email, ev.status AS zb_status, 'validation' AS reason
      FROM outreach_emails oe
      JOIN email_validations ev ON LOWER(ev.email) = LOWER(oe.recipient_email)
      WHERE oe.campaign_id = 2 AND oe.status = 'queued'
        AND ev.status IN ('invalid', 'do_not_mail', 'abuse')
      UNION ALL
      SELECT oe.id, oe.recipient_email, 'suppressed' AS zb_status, 'suppression_list' AS reason
      FROM outreach_emails oe
      JOIN outreach_unsubscribes ou ON LOWER(ou.email) = LOWER(oe.recipient_email)
      WHERE oe.campaign_id = 2 AND oe.status = 'queued'
    `);

    if (dryRun) {
      const statusBreakdown = {};
      for (const r of overlapStats.rows) statusBreakdown[r.zb_status] = parseInt(r.count);
      return res.json({
        mode: 'DRY RUN',
        c2_total_queued: parseInt(totalQueued.rows[0].count),
        already_validated: overlapStats.rows.reduce((sum, r) => sum + parseInt(r.count), 0),
        validation_breakdown: statusBreakdown,
        on_suppression_list: parseInt(suppressed.rows[0].count),
        unvalidated_no_zb_data: parseInt(unvalidated.rows[0].count),
        to_dequeue: toDequeue.rows.length,
        dequeue_sample: toDequeue.rows.slice(0, 5).map(r => ({ email: r.recipient_email, zb_status: r.zb_status, reason: r.reason })),
        execute_with: 'POST same URL with ?execute=true'
      });
    }

    // EXECUTE: dequeue the bad emails
    let dequeued = 0;
    const ids = toDequeue.rows.map(r => r.id);
    if (ids.length > 0) {
      const result = await pool.query(
        `UPDATE outreach_emails SET status = 'failed', updated_at = NOW() WHERE id = ANY($1) AND status = 'queued'`,
        [ids]
      );
      dequeued = result.rowCount;
    }

    res.json({
      mode: 'EXECUTED',
      dequeued,
      remaining_queued: parseInt(totalQueued.rows[0].count) - dequeued,
      unvalidated_still_in_queue: parseInt(unvalidated.rows[0].count)
    });

    console.log(`[C2-ZB-Cleanup] Dequeued ${dequeued} known-bad emails from C2 queue`);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Hold unvalidated C2 emails: move from 'queued' to 'pending_validation'.
// Only emails with ZB status of valid/unknown/catch-all stay queued.
app.post('/api/admin/c2-hold-unvalidated', async (req, res) => {
  try {
    const dryRun = req.query.execute !== 'true';

    const countResult = await pool.query(`
      SELECT COUNT(*) AS count FROM outreach_emails oe
      WHERE oe.campaign_id = 2 AND oe.status = 'queued'
        AND NOT EXISTS (
          SELECT 1 FROM email_validations ev
          WHERE LOWER(ev.email) = LOWER(oe.recipient_email)
            AND ev.status IN ('valid', 'unknown', 'catch-all')
        )
    `);

    const remaining = await pool.query(`
      SELECT COUNT(*) AS count FROM outreach_emails oe
      WHERE oe.campaign_id = 2 AND oe.status = 'queued'
        AND EXISTS (
          SELECT 1 FROM email_validations ev
          WHERE LOWER(ev.email) = LOWER(oe.recipient_email)
            AND ev.status IN ('valid', 'unknown', 'catch-all')
        )
    `);

    if (dryRun) {
      return res.json({
        mode: 'DRY RUN',
        to_hold: parseInt(countResult.rows[0].count),
        remaining_sendable: parseInt(remaining.rows[0].count),
        execute_with: 'POST same URL with ?execute=true'
      });
    }

    const result = await pool.query(`
      UPDATE outreach_emails SET status = 'pending_validation', updated_at = NOW()
      WHERE campaign_id = 2 AND status = 'queued'
        AND NOT EXISTS (
          SELECT 1 FROM email_validations ev
          WHERE LOWER(ev.email) = LOWER(outreach_emails.recipient_email)
            AND ev.status IN ('valid', 'unknown', 'catch-all')
        )
    `);

    res.json({ mode: 'EXECUTED', held: result.rowCount, remaining_sendable: parseInt(remaining.rows[0].count) });
    console.log(`[C2-Hold] Held ${result.rowCount} unvalidated emails, ${remaining.rows[0].count} remain sendable`);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/admin/purge-bounces', async (req, res) => {
  try {
    // 1. Find all bounced emails
    const bounced = await pool.query(
      `SELECT DISTINCT recipient_email as email FROM outreach_emails WHERE status = 'bounced' AND recipient_email IS NOT NULL`
    );
    
    let suppressed = 0, dequeued = 0, invalidated = 0;
    
    for (const row of bounced.rows) {
      const email = row.email;
      
      // 2. Add to suppression list
      try {
        await pool.query(
          `INSERT INTO outreach_unsubscribes (email, reason, unsubscribed_at) VALUES ($1, 'permanent_bounce', NOW()) ON CONFLICT (email) DO NOTHING`,
          [email]
        );
        suppressed++;
      } catch (e) { console.error('[BounceHandler] Failed to add to suppression list:', e.message); }

      // 3. Dequeue from active queues + decrement campaign counters
      const dq = await pool.query(
        `WITH dequeued AS (
          UPDATE outreach_emails SET status = 'failed', updated_at = NOW()
          WHERE recipient_email = $1 AND status = 'queued'
          RETURNING campaign_id
        )
        UPDATE outreach_campaigns SET total_queued = GREATEST(total_queued - sub.cnt, 0)
        FROM (SELECT campaign_id, COUNT(*) AS cnt FROM dequeued GROUP BY campaign_id) sub
        WHERE outreach_campaigns.id = sub.campaign_id`,
        [email]
      );
      dequeued += dq.rowCount;
      
      // 4. Mark profile as invalid
      try {
        await pool.query(
          `UPDATE scraped_cpas SET status = 'invalid' WHERE (email = $1 OR enriched_email = $1)`,
          [email]
        );
        invalidated += dq.rowCount > 0 ? 1 : 0;
      } catch (e) { console.error('[BounceHandler] Failed to mark profile as invalid:', e.message); }
    }

    res.json({ success: true, totalBounced: bounced.rows.length, suppressed, dequeued, invalidated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════
// ENGAGEMENT LAYER 1: Weekly Digest
// ═══════════════════════════════════════════════════════════════════
// Weekly digest state (in-memory)
const digestState = { running: false, lastRun: null, sent: 0, errors: 0, total: 0, remaining: 0 };

// Recovery campaign — clicked-but-not-claimed apology email
const recoveryState = { running: false, lastRun: null, sent: 0, errors: 0, total: 0, remaining: 0 };

app.post('/api/admin/send-recovery-campaign', async (req, res) => {
  if (recoveryState.running) {
    return res.status(409).json({ status: 'already_running', ...recoveryState });
  }

  try {
    // Audience: clicked in last 14 days, never claimed, not unsubscribed
    const { rows: countRows } = await pool.query(`
      SELECT COUNT(DISTINCT oe.recipient_email) as total
      FROM outreach_emails oe
      JOIN scraped_cpas sc ON sc.id = oe.recipient_id
      WHERE oe.status IN ('clicked', 'opened')
        AND oe.clicked_at > NOW() - INTERVAL '14 days'
        AND sc.claim_status IS DISTINCT FROM 'claimed'
        AND oe.recipient_email NOT IN (SELECT email FROM outreach_unsubscribes)
    `);
    const total = parseInt(countRows[0].total);

    recoveryState.running = true;
    recoveryState.lastRun = new Date().toISOString();
    recoveryState.sent = 0;
    recoveryState.errors = 0;
    recoveryState.total = total;
    recoveryState.remaining = total;

    res.status(202).json({ status: 'accepted', total, message: 'Recovery campaign processing in background' });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }

  // Process in background
  (async () => {
    try {
      const { rows: recipients } = await pool.query(`
        SELECT DISTINCT ON (oe.recipient_email)
          oe.recipient_email, oe.recipient_id,
          sc.first_name, sc.last_name
        FROM outreach_emails oe
        JOIN scraped_cpas sc ON sc.id = oe.recipient_id
        WHERE oe.status IN ('clicked', 'opened')
          AND oe.clicked_at > NOW() - INTERVAL '14 days'
          AND sc.claim_status IS DISTINCT FROM 'claimed'
          AND oe.recipient_email NOT IN (SELECT email FROM outreach_unsubscribes)
        ORDER BY oe.recipient_email, oe.clicked_at DESC
      `);

      for (let i = 0; i < recipients.length; i += 50) {
        const batch = recipients.slice(i, i + 50);
        for (const r of batch) {
          try {
            let firstName = r.first_name || '';
            if (firstName.includes(',')) {
              const parts = firstName.split(',').map(s => s.trim());
              firstName = parts[1] || parts[0];
            }
            if (!firstName) firstName = 'there';

            const subject = `${firstName}, the claim link is finally fixed`;
            const claimUrl = claimRedirectUrl(r.recipient_id);
            const unsubUrl = `${BACKEND_URL}/api/unsubscribe/${r.recipient_email}`;

            const html = `<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;background:#fff;padding:32px;color:#1a1a1a;">
              <p style="font-size:15px;line-height:1.7;margin:0 0 16px;">Hi ${firstName},</p>
              <p style="font-size:15px;line-height:1.7;margin:0 0 16px;">I owe you an honest apology. You clicked through to your profile on <strong>CanadaAccountants</strong> recently, but the link I sent you was broken &mdash; it dropped you on a page that couldn't actually claim anything. I tried to fix it yesterday and accidentally sent you a second broken link. I'm sorry.</p>
              <p style="font-size:15px;line-height:1.7;margin:0 0 16px;">The button below is the real, working one. I personally tested it end-to-end this time. Your AI bio is already built and waiting. Claiming takes about 30 seconds, and it's free.</p>
              <p style="font-size:15px;line-height:1.7;margin:0 0 24px;">Thank you for your patience with me on this.</p>
              <p style="font-size:15px;line-height:1.7;margin:0 0 28px;">&mdash; Arthur Kostaras</p>
              <table cellpadding="0" cellspacing="0" style="margin:0 auto;"><tr><td style="background:linear-gradient(135deg,#2563eb,#1e3a8a);border-radius:6px;padding:14px 32px;"><a href="${claimUrl}" style="color:#fff;text-decoration:none;font-size:16px;font-weight:600;">Claim Your Profile &rarr;</a></td></tr></table>
              <p style="margin:32px 0 0;color:#999;font-size:11px;text-align:center;"><a href="${unsubUrl}" style="color:#999;">Unsubscribe</a> &middot; CanadaAccountants.app</p>
            </div>`;

            await sendEmail({ to: r.recipient_email, subject, html, from: OUTREACH_FROM });
            recoveryState.sent++;
          } catch (e) {
            console.error(`[Recovery] Failed for ${r.recipient_email}:`, e.message);
            recoveryState.errors++;
          }
          recoveryState.remaining--;
        }
        await new Promise(r => setTimeout(r, 1000));
      }
      console.log(`[Recovery] Complete: sent=${recoveryState.sent}, errors=${recoveryState.errors}`);
    } catch (err) {
      console.error('[Recovery] Fatal:', err.message);
    } finally {
      recoveryState.running = false;
    }
  })();
});

app.get('/api/admin/recovery-status', async (req, res) => {
  res.json(recoveryState);
});

app.post('/api/admin/send-weekly-digest', requireLegacyProBlasts, async (req, res) => {
  if (digestState.running) {
    return res.status(409).json({ status: 'already_running', ...digestState });
  }

  // Count recipients first
  try {
    const { rows } = await pool.query(
      `SELECT COUNT(DISTINCT recipient_email) as total FROM outreach_emails
       WHERE status IN ('sent','delivered','opened','clicked')
         AND recipient_email NOT IN (SELECT email FROM outreach_unsubscribes)`
    );
    const total = parseInt(rows[0].total);
    digestState.running = true;
    digestState.lastRun = new Date().toISOString();
    digestState.sent = 0;
    digestState.errors = 0;
    digestState.total = total;
    digestState.remaining = total;

    res.status(202).json({ status: 'accepted', total, message: 'Digest processing in background' });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }

  // Process in background
  (async () => {
    try {
      const delay = ms => new Promise(r => setTimeout(r, ms));

      const { rows: recipients } = await pool.query(
        `SELECT DISTINCT recipient_email FROM outreach_emails
         WHERE status IN ('sent','delivered','opened','clicked')
           AND recipient_email NOT IN (SELECT email FROM outreach_unsubscribes)`
      );

      for (let i = 0; i < recipients.length; i += 50) {
        const batch = recipients.slice(i, i + 50);
        for (const r of batch) {
          try {
            const { rows: cpas } = await pool.query(
              `SELECT id, first_name, last_name, city, province, phone, designation, firm_name
               FROM scraped_cpas WHERE COALESCE(enriched_email, email) = $1 LIMIT 1`,
              [r.recipient_email]
            );
            if (cpas.length === 0) { digestState.remaining--; continue; }
            const cpa = cpas[0];
            const province = (cpa.province || 'ON').toUpperCase();
            // Real 7-day views only (2026-10-05). The random view count, the
            // random rank and the "search appearances" row (which was really the
            // number of CPAs in the city) are gone. No views, no email.
            const views = await countRealProfileViews(cpa.id, 7);
            if (views === 0) { digestState.remaining--; continue; }
            let tip = '';
            if (!cpa.phone) tip = 'Add your phone number so clients can reach you directly.';
            else if (!cpa.firm_name) tip = 'Add your firm name — it builds trust and improves search ranking.';
            else tip = 'Your profile is looking strong! Consider upgrading for priority placement.';
            const firstName = cpa.first_name || 'there';
            const city = cpa.city || province;
            const subject = `Your profile this week — ${views} views in ${city}`;
            const profileUrl = claimRedirectUrl(cpa.id);
            const html = `<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;background:#fff;padding:24px;"><h2 style="color:#1e3a8a;">Weekly Profile Report</h2><p>Hi ${firstName},</p><div style="text-align:center;margin:20px 0;padding:20px;background:#f0f7ff;border-radius:12px;"><div style="font-size:48px;font-weight:bold;color:#2563eb;">${views}</div><div style="color:#666;font-size:14px;">profile views this week</div></div><div style="margin:20px 0;padding:16px;background:#fffbeb;border-left:4px solid #f59e0b;border-radius:4px;"><strong style="color:#92400e;">Tip to boost your profile:</strong><p style="margin:8px 0 0;color:#78350f;">${tip}</p></div><p style="text-align:center;margin:24px 0;"><a href="${profileUrl}" style="display:inline-block;background:#2563eb;color:#fff;padding:14px 32px;border-radius:8px;text-decoration:none;font-weight:600;">View Your Profile</a></p><p style="color:#999;font-size:11px;">CanadaAccountants.app<br><a href="${BACKEND_URL}/api/unsubscribe?email=${encodeURIComponent(r.recipient_email)}">Unsubscribe</a></p></div>`;
            await sendEmail({ to: r.recipient_email, subject, html, from: OUTREACH_FROM });
            digestState.sent++;
          } catch (e) {
            console.error(`[WeeklyDigest] Failed for ${r.recipient_email}:`, e.message);
            digestState.errors++;
          }
          digestState.remaining--;
        }
        await delay(1000); // 1s between batches of 50
      }
      console.log(`[WeeklyDigest] Complete: sent=${digestState.sent}, errors=${digestState.errors}, total=${digestState.total}`);
    } catch (err) {
      console.error('[WeeklyDigest] Fatal:', err.message);
    } finally {
      digestState.running = false;
    }
  })();
});

app.get('/api/admin/digest-status', async (req, res) => {
  res.json(digestState);
});

// ═══════════════════════════════════════════════════════════════════
// ENGAGEMENT LAYER 2: Behavioral Sequences
// ═══════════════════════════════════════════════════════════════════
app.post('/api/admin/send-behavioral-sequences', requireLegacyProBlasts, async (req, res) => {
  try {
    const delay = ms => new Promise(r => setTimeout(r, ms));
    const counts = { segmentA: 0, segmentB: 0, segmentC: 0, segmentD: 0, segmentE: 0 };

    // Helper: check unsubscribed
    const isUnsubscribed = async (email) => {
      const { rows } = await pool.query('SELECT 1 FROM outreach_unsubscribes WHERE email = $1', [email]);
      return rows.length > 0;
    };

    // Helper: get CPA by email
    const getCPA = async (email) => {
      const { rows } = await pool.query(
        `SELECT id, first_name, last_name, city, province, designation, firm_name, designation, generated_bio
         FROM scraped_cpas WHERE COALESCE(enriched_email, email) = $1 LIMIT 1`, [email]
      );
      return rows[0] || null;
    };

    // SEGMENT A: Opened but never clicked — send bio text in email
    const { rows: segA } = await pool.query(
      `SELECT DISTINCT recipient_email FROM outreach_emails
       WHERE opened_at IS NOT NULL AND clicked_at IS NULL
         AND recipient_email NOT IN (SELECT email FROM outreach_unsubscribes)`
    );
    for (const r of segA) {
      try {
        const cpa = await getCPA(r.recipient_email);
        if (!cpa) continue;
        const bio = cpa.generated_bio || 'Your AI-generated bio is ready to preview when you claim your profile.';
        const html = `
<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:24px;">
  <p>Hi ${cpa.first_name || 'there'},</p>
  <p>We generated a professional bio for your CanadaAccountants profile. Here's a preview:</p>
  <blockquote style="margin:16px 0;padding:16px;background:#f8fafc;border-left:4px solid #2563eb;border-radius:4px;font-style:italic;color:#334155;">${bio}</blockquote>
  <p>Claim your profile to customize it and make it live for prospective clients.</p>
  <p style="text-align:center;"><a href="${claimRedirectUrl(cpa.id)}" style="display:inline-block;background:#2563eb;color:#fff;padding:12px 28px;border-radius:6px;text-decoration:none;font-weight:600;">Claim & Customize Your Bio</a></p>
  <p style="color:#999;font-size:11px;">CanadaAccountants.app | Toronto, ON, Canada<br><a href="${BACKEND_URL}/api/unsubscribe?email=${encodeURIComponent(r.recipient_email)}">Unsubscribe</a></p>
</div>`;
        await sendEmail({ to: r.recipient_email, subject: `${cpa.first_name || 'Hi'}, here's your AI-generated professional bio`, html, from: OUTREACH_FROM });
        counts.segmentA++;
        await delay(2000);
      } catch (e) { console.error(`[BehavioralA] ${r.recipient_email}:`, e.message); }
    }

    // SEGMENT B: Clicked but never claimed — send social proof
    const { rows: segB } = await pool.query(
      `SELECT DISTINCT oe.recipient_email FROM outreach_emails oe
       JOIN scraped_cpas sc ON COALESCE(sc.enriched_email, sc.email) = oe.recipient_email
       WHERE oe.clicked_at IS NOT NULL AND (sc.claim_status IS NULL OR sc.claim_status != 'claimed')
         AND oe.recipient_email NOT IN (SELECT email FROM outreach_unsubscribes)`
    );
    for (const r of segB) {
      try {
        const cpa = await getCPA(r.recipient_email);
        if (!cpa) continue;
        const { rows: claimCount } = await pool.query(
          `SELECT COUNT(*) FROM scraped_cpas WHERE claim_status = 'claimed' AND province = $1`, [cpa.province || 'ON']
        );
        const claimed = parseInt(claimCount[0].count) || 0;
        const html = `
<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:24px;">
  <p>Hi ${cpa.first_name || 'there'},</p>
  <p><strong>${claimed} CPAs in ${cpa.province || 'your province'}</strong> have already claimed their profiles on CanadaAccountants this month.</p>
  <p>Claimed profiles include registry-checked badges, AI bios, and direct client contact — all at no cost.</p>
  <p>Don't let competitors in ${cpa.city || 'your city'} get ahead.</p>
  <p style="text-align:center;"><a href="${claimRedirectUrl(cpa.id)}" style="display:inline-block;background:#059669;color:#fff;padding:14px 32px;border-radius:8px;text-decoration:none;font-weight:600;">Claim Your Profile Now</a></p>
  <p style="color:#999;font-size:11px;">CanadaAccountants.app | Toronto, ON, Canada<br><a href="${BACKEND_URL}/api/unsubscribe?email=${encodeURIComponent(r.recipient_email)}">Unsubscribe</a></p>
</div>`;
        await sendEmail({ to: r.recipient_email, subject: `${claimed} CPAs in ${cpa.province || 'your province'} just claimed their profiles`, html, from: OUTREACH_FROM });
        counts.segmentB++;
        await delay(2000);
      } catch (e) { console.error(`[BehavioralB] ${r.recipient_email}:`, e.message); }
    }

    // SEGMENT C: Multi-click — send ultra-direct with magic link JWT
    const { rows: segC } = await pool.query(
      `SELECT recipient_email, COUNT(clicked_at) as clicks FROM outreach_emails
       WHERE clicked_at IS NOT NULL
         AND recipient_email NOT IN (SELECT email FROM outreach_unsubscribes)
       GROUP BY recipient_email HAVING COUNT(clicked_at) >= 2`
    );
    for (const r of segC) {
      try {
        const cpa = await getCPA(r.recipient_email);
        if (!cpa) continue;
        // 2026-05-29 F2 (P2a): magic-link claim token. Signs with JWT_SECRET (same
        // env var as every other JWT site in this file). The previous magic-link
        // fallback was a distinct historic placeholder; this signing path is
        // preserved pending a separate wire-up-or-remove decision — no backend
        // route currently verifies this token's payload. See KNOWN-BUGS MAGIC-LINK-001.
        const magicToken = jwt.sign({ email: r.recipient_email, cpaId: cpa.id, action: 'claim' }, JWT_SECRET, { expiresIn: '7d' });
        const magicLink = `${FRONTEND_URL}/claim?token=${magicToken}`;
        const html = `
<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:24px;">
  <p>Hi ${cpa.first_name || 'there'},</p>
  <p>You've visited your profile multiple times — clearly it matters to you. Let's make it official.</p>
  <p>We've created a <strong>one-click claim link</strong> just for you. No forms, no passwords — just click and your profile is claimed instantly:</p>
  <p style="text-align:center;margin:24px 0;"><a href="${magicLink}" style="display:inline-block;background:#2563eb;color:#fff;padding:16px 40px;border-radius:8px;text-decoration:none;font-weight:700;font-size:18px;">Claim in One Click</a></p>
  <p style="color:#888;font-size:13px;">This link expires in 7 days and is unique to you.</p>
  <p style="color:#999;font-size:11px;">CanadaAccountants.app | Toronto, ON, Canada<br><a href="${BACKEND_URL}/api/unsubscribe?email=${encodeURIComponent(r.recipient_email)}">Unsubscribe</a></p>
</div>`;
        await sendEmail({ to: r.recipient_email, subject: `${cpa.first_name || 'Hi'}, claim your profile in one click`, html, from: OUTREACH_FROM });
        counts.segmentC++;
        await delay(2000);
      } catch (e) { console.error(`[BehavioralC] ${r.recipient_email}:`, e.message); }
    }

    // SEGMENT D: Claimed but no return — send activity update
    const { rows: segD } = await pool.query(
      `SELECT DISTINCT COALESCE(sc.enriched_email, sc.email) as email, sc.id, sc.first_name, sc.city, sc.province
       FROM scraped_cpas sc
       WHERE sc.claim_status = 'claimed'
         AND COALESCE(sc.enriched_email, sc.email) NOT IN (SELECT email FROM outreach_unsubscribes)`
    );
    for (const r of segD) {
      try {
        if (!r.email) continue;
        const { rows: visits } = await pool.query(
          'SELECT COUNT(*) FROM profile_visits WHERE profile_id = $1', [r.id]
        );
        const visitCount = parseInt(visits[0].count) || 0;
        const html = `
<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:24px;">
  <p>Hi ${r.first_name || 'there'},</p>
  <p>Quick update on your CanadaAccountants profile:</p>
  <div style="padding:16px;background:#f0fdf4;border-radius:8px;margin:16px 0;">
    <p style="margin:0;"><strong>${visitCount}</strong> total profile views</p>
    <p style="margin:8px 0 0;color:#666;">Clients in ${r.city || r.province || 'your area'} are actively searching for CPAs.</p>
  </div>
  <p>Keep your profile updated to maintain visibility. Consider adding new specializations or updating your bio.</p>
  <p style="text-align:center;"><a href="${FRONTEND_URL}/profile?id=${r.id}" style="display:inline-block;background:#2563eb;color:#fff;padding:12px 28px;border-radius:6px;text-decoration:none;font-weight:600;">View Your Dashboard</a></p>
  <p style="color:#999;font-size:11px;">CanadaAccountants.app | Toronto, ON, Canada<br><a href="${BACKEND_URL}/api/unsubscribe?email=${encodeURIComponent(r.email)}">Unsubscribe</a></p>
</div>`;
        await sendEmail({ to: r.email, subject: `Activity update: ${visitCount} views on your CanadaAccountants profile`, html, from: OUTREACH_FROM });
        counts.segmentD++;
        await delay(2000);
      } catch (e) { console.error(`[BehavioralD] ${r.email}:`, e.message); }
    }

    // SEGMENT E: Upgrade candidates — claimed but no subscription
    const { rows: segE } = await pool.query(
      `SELECT sc.id, sc.first_name, sc.city, sc.province, COALESCE(sc.enriched_email, sc.email) as email
       FROM scraped_cpas sc
       LEFT JOIN users u ON sc.claimed_by = u.id
       WHERE sc.claim_status = 'claimed'
         AND (u.subscription_tier IS NULL OR u.subscription_tier = '')
         AND COALESCE(sc.enriched_email, sc.email) NOT IN (SELECT email FROM outreach_unsubscribes)`
    );
    for (const r of segE) {
      try {
        if (!r.email) continue;
        const html = `
<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:24px;">
  <p>Hi ${r.first_name || 'there'},</p>
  <p>Your free profile on CanadaAccountants is live. Here is what a paid plan adds.</p>
  <p>Upgraded members get:</p>
  <ul style="color:#334155;">
    <li><strong>Priority placement</strong> in ${r.city || r.province || 'local'} search results</li>
    <li><strong>AI-powered client matching</strong> based on specialization</li>
    <li><strong>Monthly analytics report</strong> with competitor benchmarks</li>
  </ul>
  <p style="text-align:center;margin:24px 0;"><a href="${FRONTEND_URL}/pricing" style="display:inline-block;background:#059669;color:#fff;padding:14px 32px;border-radius:8px;text-decoration:none;font-weight:600;">See Upgrade Options</a></p>
  <p style="color:#888;font-size:13px;">Plans start at $199/year. Cancel anytime.</p>
  <p style="color:#999;font-size:11px;">CanadaAccountants.app | Toronto, ON, Canada<br><a href="${BACKEND_URL}/api/unsubscribe?email=${encodeURIComponent(r.email)}">Unsubscribe</a></p>
</div>`;
        await sendEmail({ to: r.email, subject: `${r.first_name || 'Hi'}, unlock priority placement for your CPA profile`, html, from: OUTREACH_FROM });
        counts.segmentE++;
        await delay(2000);
      } catch (e) { console.error(`[BehavioralE] ${r.email}:`, e.message); }
    }

    res.json({ success: true, ...counts, totalProcessed: Object.values(counts).reduce((a, b) => a + b, 0) });
  } catch (err) {
    console.error('[BehavioralSequences] Error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════
// ENGAGEMENT LAYER 3: Visitor Notifications
// ═══════════════════════════════════════════════════════════════════
app.post('/api/admin/send-visitor-notifications', async (req, res) => {
  try {
    // GATED behind CLIENT_SIGNAL_ENABLED (default OFF), the same own-flag as the Client Signal cron
    // (both are profile-interest professional-notify, distinct from friction match-notify).
    if (process.env.CLIENT_SIGNAL_ENABLED !== 'true') {
      return res.json({ success: true, skipped: true, reason: 'CLIENT_SIGNAL_ENABLED off — professional notify suppressed', notified: 0 });
    }
    const delay = ms => new Promise(r => setTimeout(r, ms));

    // Get un-notified visits grouped by profile
    const { rows: visits } = await pool.query(
      `SELECT pv.profile_id, COUNT(*) as visit_count, MAX(pv.visited_at) as last_visit
       FROM profile_visits pv
       WHERE pv.notified = false
       GROUP BY pv.profile_id`
    );

    let sent = 0, failed = 0, enriched = 0;
    for (const v of visits) {
      try {
        const { rows: cpas } = await pool.query(
          `SELECT id, first_name, last_name, city, province, COALESCE(enriched_email, email) as email, claim_status
           FROM scraped_cpas WHERE id = $1`, [v.profile_id]
        );
        if (cpas.length === 0) continue;
        const cpa = cpas[0];
        if (!cpa.email) continue;

        // Check unsubscribe
        const { rows: unsub } = await pool.query('SELECT 1 FROM outreach_unsubscribes WHERE email = $1', [cpa.email]);
        if (unsub.length > 0) continue;

        const viewText = parseInt(v.visit_count) === 1 ? 'Someone viewed' : `${v.visit_count} people viewed`;
        let subject, html;

        // Search event enrichment for unclaimed profiles
        let matchingSearch = null;
        if (!cpa.claim_status || cpa.claim_status !== 'claimed') {
          try {
            const { rows: searchRows } = await pool.query(`
              SELECT * FROM search_events
              WHERE LOWER(city) = LOWER($1)
                AND timestamp > NOW() - INTERVAL '30 minutes'
                AND platform = 'accountants'
              ORDER BY timestamp DESC LIMIT 1
            `, [cpa.city]);
            if (searchRows.length > 0) matchingSearch = searchRows[0];
          } catch (searchErr) {
            console.log('[VisitorNotify] search_events lookup failed (non-fatal):', searchErr.message);
          }
        }

        if (matchingSearch && matchingSearch.specialty) {
          // Enriched notification with search context
          const name = cpa.first_name || 'there';
          const city = matchingSearch.city || cpa.city || 'your area';
          const specialty = matchingSearch.specialty;
          subject = `${name}, a business in ${city} searching for a ${specialty} CPA just viewed your profile`;
          html = `
<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:24px;">
  <p>Hi ${name},</p>
  <div style="text-align:center;margin:20px 0;padding:20px;background:#fef3c7;border-radius:12px;">
    <div style="font-size:36px;">🔍</div>
    <div style="font-size:20px;font-weight:bold;color:#92400e;margin-top:8px;">A ${specialty} CPA search in ${city} led to your profile</div>
    <div style="color:#78350f;font-size:14px;margin-top:4px;">Last visit: ${new Date(v.last_visit).toLocaleDateString('en-CA')}</div>
  </div>
  <p>Someone in ${city} searched for a <strong>${specialty}</strong> CPA and visited your profile — but it's unclaimed so we can't make the introduction yet. Claim your profile to be connected.</p>
  <p style="text-align:center;margin:24px 0;"><a href="${claimRedirectUrl(cpa.id)}" style="display:inline-block;background:#059669;color:#fff;padding:14px 32px;border-radius:8px;text-decoration:none;font-weight:600;">Claim & Get Introduced →</a></p>
  <p style="color:#999;font-size:11px;">CanadaAccountants.app | Toronto, ON, Canada<br><a href="${BACKEND_URL}/api/unsubscribe?email=${encodeURIComponent(cpa.email)}">Unsubscribe</a></p>
</div>`;
          enriched++;
        } else {
          // Generic notification (existing behavior)
          subject = `${viewText} your CanadaAccountants profile`;
          html = `
<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:24px;">
  <p>Hi ${cpa.first_name || 'there'},</p>
  <div style="text-align:center;margin:20px 0;padding:20px;background:#fef3c7;border-radius:12px;">
    <div style="font-size:36px;">👀</div>
    <div style="font-size:20px;font-weight:bold;color:#92400e;margin-top:8px;">${viewText} your profile</div>
    <div style="color:#78350f;font-size:14px;margin-top:4px;">Last visit: ${new Date(v.last_visit).toLocaleDateString('en-CA')}</div>
  </div>
  <p>Potential clients in ${cpa.city || cpa.province || 'your area'} are actively looking at your credentials. Make sure your profile is complete and up to date.</p>
  <p style="text-align:center;margin:24px 0;"><a href="${claimRedirectUrl(cpa.id)}" style="display:inline-block;background:#2563eb;color:#fff;padding:14px 32px;border-radius:8px;text-decoration:none;font-weight:600;">View Your Profile</a></p>
  <p style="color:#999;font-size:11px;">CanadaAccountants.app | Toronto, ON, Canada<br><a href="${BACKEND_URL}/api/unsubscribe?email=${encodeURIComponent(cpa.email)}">Unsubscribe</a></p>
</div>`;
        }
        await sendEmail({ to: cpa.email, subject, html, from: OUTREACH_FROM });

        // Mark visits as notified
        await pool.query('UPDATE profile_visits SET notified = true WHERE profile_id = $1 AND notified = false', [v.profile_id]);
        sent++;
        await delay(2000);
      } catch (e) {
        console.error(`[VisitorNotify] profile_id=${v.profile_id}:`, e.message);
        failed++;
      }
    }
    res.json({ success: true, sent, failed, enriched, totalProfiles: visits.length });
  } catch (err) {
    console.error('[VisitorNotifications] Error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════
// ENGAGEMENT LAYER 4: Competitive Report
// ═══════════════════════════════════════════════════════════════════
app.post('/api/admin/send-competitive-report', requireLegacyProBlasts, async (req, res) => {
  try {
    const delay = ms => new Promise(r => setTimeout(r, ms));
    const now = new Date();
    const monthName = now.toLocaleString('en-US', { month: 'long', year: 'numeric' });

    // Get province stats
    const { rows: provinceStats } = await pool.query(
      `SELECT province, COUNT(*) as total FROM scraped_cpas WHERE province IS NOT NULL GROUP BY province`
    );
    const statsMap = {};
    // Real counts only (2026-10-05): "new claims" was population weight x 3 and
    // "avg. profile score" a constant 50; both rows are removed from the email.
    for (const s of provinceStats) {
      statsMap[s.province] = { total: parseInt(s.total) };
    }

    // Get all emailed professionals grouped by province
    const { rows: recipients } = await pool.query(
      `SELECT DISTINCT oe.recipient_email, sc.id, sc.first_name, sc.province
       FROM outreach_emails oe
       JOIN scraped_cpas sc ON COALESCE(sc.enriched_email, sc.email) = oe.recipient_email
       WHERE oe.status IN ('sent','delivered','opened','clicked')
         AND oe.recipient_email NOT IN (SELECT email FROM outreach_unsubscribes)
         AND sc.province IS NOT NULL`
    );

    let sent = 0, failed = 0;
    for (const r of recipients) {
      try {
        const stats = statsMap[r.province];
        if (!stats) continue;
        const subject = `CPA Market Report — ${r.province} ${monthName}`;
        const html = `
<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:24px;">
  <h2 style="color:#1e3a8a;border-bottom:2px solid #2563eb;padding-bottom:12px;">CPA Market Report: ${r.province}</h2>
  <p>Hi ${r.first_name || 'there'},</p>
  <p>Here's your monthly competitive intelligence briefing for CPAs in ${r.province}:</p>
  <table style="width:100%;border-collapse:collapse;margin:20px 0;">
    <tr style="background:#f8fafc;"><td style="padding:12px;border:1px solid #e2e8f0;font-weight:bold;">Total CPAs listed</td><td style="padding:12px;border:1px solid #e2e8f0;text-align:right;font-size:18px;color:#2563eb;">${stats.total.toLocaleString()}</td></tr>
  </table>
  <div style="padding:16px;background:#eff6ff;border-radius:8px;margin:16px 0;">
    <p style="margin:0;font-weight:bold;color:#1e3a8a;">What this means for you:</p>
    <p style="margin:8px 0 0;color:#334155;">Competition is growing. CPAs with claimed, complete profiles are capturing the majority of client inquiries. Make sure your profile stands out.</p>
  </div>
  <p style="text-align:center;margin:24px 0;"><a href="${claimRedirectUrl(r.id)}" style="display:inline-block;background:#2563eb;color:#fff;padding:14px 32px;border-radius:8px;text-decoration:none;font-weight:600;">Update Your Profile</a></p>
  <p style="color:#999;font-size:11px;">CanadaAccountants.app | Toronto, ON, Canada<br><a href="${BACKEND_URL}/api/unsubscribe?email=${encodeURIComponent(r.recipient_email)}">Unsubscribe</a></p>
</div>`;
        await sendEmail({ to: r.recipient_email, subject, html, from: OUTREACH_FROM });
        sent++;
        await delay(2000);
      } catch (e) {
        console.error(`[CompetitiveReport] ${r.recipient_email}:`, e.message);
        failed++;
      }
    }
    res.json({ success: true, sent, failed, total: recipients.length });
  } catch (err) {
    console.error('[CompetitiveReport] Error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════
// ENGAGEMENT LAYER 5: AI Market Briefs
// ═══════════════════════════════════════════════════════════════════
app.post('/api/admin/send-ai-briefs', async (req, res) => {
  try {
    const Anthropic = require('@anthropic-ai/sdk');
    const aiClient = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
    const delay = ms => new Promise(r => setTimeout(r, ms));
    const now = new Date();
    const monthName = now.toLocaleString('en-US', { month: 'long', year: 'numeric' });

    // Generate and cache briefs per province
    const briefCache = {};
    const provinces = ['ON', 'QC', 'BC', 'AB', 'MB', 'SK', 'NS', 'NB', 'NL', 'PE'];
    const PROVINCE_NAMES = { ON: 'Ontario', QC: 'Quebec', BC: 'British Columbia', AB: 'Alberta', MB: 'Manitoba', SK: 'Saskatchewan', NS: 'Nova Scotia', NB: 'New Brunswick', NL: 'Newfoundland and Labrador', PE: 'Prince Edward Island' };

    for (const prov of provinces) {
      try {
        const message = await aiClient.messages.create({
          model: 'claude-haiku-4-5-20251001',
          max_tokens: 400,
          messages: [{ role: 'user', content: `Write a 3-paragraph market brief for CPAs (Chartered Professional Accountants) in ${PROVINCE_NAMES[prov]}, Canada. Include current trends, client demand drivers, and one actionable tip. Keep it under 200 words. Professional tone. Do not use markdown headers.` }]
        });
        briefCache[prov] = message.content[0].text.trim();
      } catch (e) {
        console.error(`[AIBriefs] Failed to generate brief for ${prov}:`, e.message);
        briefCache[prov] = `The CPA market in ${PROVINCE_NAMES[prov]} continues to show strong demand, particularly in advisory services and tax planning. Firms that invest in digital presence and specialization are seeing the strongest client growth. Consider highlighting your niche expertise to stand out in an increasingly competitive market.`;
      }
    }

    // Get all emailed professionals by province
    const { rows: recipients } = await pool.query(
      `SELECT DISTINCT oe.recipient_email, sc.id, sc.first_name, sc.province
       FROM outreach_emails oe
       JOIN scraped_cpas sc ON COALESCE(sc.enriched_email, sc.email) = oe.recipient_email
       WHERE oe.status IN ('sent','delivered','opened','clicked')
         AND oe.recipient_email NOT IN (SELECT email FROM outreach_unsubscribes)
         AND sc.province IS NOT NULL`
    );

    let sent = 0, failed = 0;
    for (const r of recipients) {
      try {
        const brief = briefCache[r.province] || briefCache['ON'] || 'Market brief unavailable.';
        const provinceName = PROVINCE_NAMES[r.province] || r.province;
        const subject = `AI Market Brief: CPA trends in ${provinceName} — ${monthName}`;
        const html = `
<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:24px;">
  <div style="background:linear-gradient(135deg,#1e3a8a,#2563eb);color:#fff;padding:24px;border-radius:12px 12px 0 0;">
    <h2 style="margin:0;font-size:20px;">AI Market Brief</h2>
    <p style="margin:8px 0 0;opacity:0.9;font-size:14px;">CPA Trends in ${provinceName} | ${monthName}</p>
  </div>
  <div style="padding:24px;background:#f8fafc;border-radius:0 0 12px 12px;border:1px solid #e2e8f0;border-top:none;">
    <p>Hi ${r.first_name || 'there'},</p>
    <p>Here is your AI-generated market intelligence brief:</p>
    <div style="margin:16px 0;padding:20px;background:#fff;border-radius:8px;border:1px solid #e2e8f0;line-height:1.7;color:#334155;">${brief.replace(/\n/g, '<br><br>')}</div>
    <p style="color:#64748b;font-size:13px;">This brief was generated by AI based on current market data and trends. For personalized insights, visit your dashboard.</p>
    <p style="text-align:center;margin:24px 0;"><a href="${FRONTEND_URL}/profile?id=${r.id}" style="display:inline-block;background:#2563eb;color:#fff;padding:14px 32px;border-radius:8px;text-decoration:none;font-weight:600;">View Your Dashboard</a></p>
  </div>
  <p style="color:#999;font-size:11px;margin-top:16px;">CanadaAccountants.app | Toronto, ON, Canada<br><a href="${BACKEND_URL}/api/unsubscribe?email=${encodeURIComponent(r.recipient_email)}">Unsubscribe</a></p>
</div>`;
        await sendEmail({ to: r.recipient_email, subject, html, from: OUTREACH_FROM });
        sent++;
        await delay(2000);
      } catch (e) {
        console.error(`[AIBriefs] ${r.recipient_email}:`, e.message);
        failed++;
      }
    }
    res.json({ success: true, sent, failed, total: recipients.length, provincesGenerated: Object.keys(briefCache).length });
  } catch (err) {
    console.error('[AIBriefs] Error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Search event analytics
app.get('/api/admin/search-events', async (req, res) => {
  try {
    const { city, specialty, since } = req.query;
    const conditions = [];
    const values = [];
    let idx = 1;
    if (city) { conditions.push(`city ILIKE $${idx}`); values.push(`%${city}%`); idx++; }
    if (specialty) { conditions.push(`specialty ILIKE $${idx}`); values.push(`%${specialty}%`); idx++; }
    if (since) { conditions.push(`timestamp >= $${idx}`); values.push(since); idx++; }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const events = await pool.query(`SELECT * FROM search_events ${where} ORDER BY timestamp DESC LIMIT 100`, values);
    const topSearches = await pool.query(
      `SELECT city, specialty, COUNT(*) as count FROM search_events WHERE timestamp >= NOW() - INTERVAL '7 days' GROUP BY city, specialty ORDER BY count DESC LIMIT 20`
    );
    res.json({ success: true, events: events.rows, top_searches_7d: topSearches.rows, total: events.rows.length });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch search events', details: error.message });
  }
});

// Matched professionals landing page API
app.get('/api/matched-professionals', async (req, res) => {
  try {
    const { province, specialty } = req.query;
    if (!province) return res.status(400).json({ error: 'Province required' });

    // Score and rank professionals
    const { rows } = await pool.query(`
      SELECT id, first_name, last_name, firm_name, city, province, designation,
             generated_bio, claim_status, phone, founding_member
      FROM scraped_cpas
      WHERE province = $1
        AND COALESCE(enriched_email, email) IS NOT NULL
      ORDER BY
        CASE WHEN founding_member = TRUE THEN 0 ELSE 1 END,
        CASE WHEN claim_status = 'claimed' THEN 0 ELSE 1 END,
        CASE WHEN generated_bio IS NOT NULL THEN 0 ELSE 1 END,
        CASE WHEN phone IS NOT NULL THEN 0 ELSE 1 END
      LIMIT 20
    `, [province]);

    // Calculate SEO scores and build response
    const professionals = rows.map(p => {
      let firstName = p.first_name || '';
      let lastName = p.last_name || '';
      if (firstName.includes(',') && !lastName) {
        const parts = firstName.split(',').map(s => s.trim());
        lastName = parts[0];
        firstName = parts[1] || '';
      }
      const name = `${firstName} ${lastName}`.trim();

      let score = 30; // base
      if (p.generated_bio) score += 25;
      if (p.phone) score += 15;
      if (p.firm_name) score += 10;
      if (p.designation) score += 10;
      if (p.claim_status === 'claimed') score += 10;

      return {
        id: p.id,
        name,
        first_name: firstName,
        last_name: lastName,
        firm_name: p.firm_name,
        city: p.city,
        province: p.province,
        designation: p.designation,
        bio_excerpt: p.generated_bio ? p.generated_bio.substring(0, 200) + '...' : null,
        seo_score: score,
        claimed: p.claim_status === 'claimed',
        founding_member: p.founding_member || false,
        profile_url: `/profile?id=${p.id}`
      };
    });

    // Sort by score descending, take top 3
    professionals.sort((a, b) => b.seo_score - a.seo_score);
    const top3 = professionals.slice(0, 3);

    res.json({
      success: true,
      province,
      specialty: specialty || null,
      professionals: top3,
      total_in_province: rows.length
    });
  } catch (error) {
    console.error('[MatchedProfessionals] Error:', error.message);
    res.status(500).json({ error: 'Failed to fetch matched professionals' });
  }
});

// Client-signal email trigger — fires when a search event matches unclaimed professionals
app.post('/api/admin/trigger-client-signal', async (req, res) => {
  try {
    const { search_event_id } = req.body;

    // Get the search event
    const { rows: events } = await pool.query(
      'SELECT * FROM search_events WHERE id = $1', [search_event_id]
    );
    if (events.length === 0) return res.status(404).json({ error: 'Search event not found' });
    const event = events[0];

    const result = await processClientSignal(event);
    res.json({ success: true, ...result });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Background: process recent search events for client signals
async function processClientSignal(event) {
  // GATED behind its OWN flag CLIENT_SIGNAL_ENABLED (default OFF), separate from the friction
  // match-notify flag. This leg auto-runs every 15 min and emails claimed + unclaimed CPAs on
  // search events; it produced the 2026-06-10 03:16 UTC send to a claimed CPA un-reviewed. It
  // does NOT ride along on FRICTION_NOTIFY_ENABLED: a cron that emails unclaimed professionals
  // stays off pending its own review (CASL basis for unclaimed recipients is unestablished).
  if (process.env.CLIENT_SIGNAL_ENABLED !== 'true') {
    console.log(`[ClientSignal][DRY-RUN] search event ${event && event.id} (${event && (event.city || event.province)}) — professional notify suppressed (CLIENT_SIGNAL_ENABLED off)`);
    return { triggered: 0, reason: 'CLIENT_SIGNAL_ENABLED off' };
  }
  const city = event.city;
  const province = event.province;
  const specialty = event.specialty;

  if (!province && !city) return { triggered: 0, reason: 'No location in search event' };

  const locationConditions = [];
  const locationParams = [];
  let idx = 1;
  if (province) { locationConditions.push(`province = $${idx}`); locationParams.push(province); idx++; }
  if (city) { locationConditions.push(`LOWER(city) = LOWER($${idx})`); locationParams.push(city); idx++; }

  let sentClaimed = 0;
  let sentUnclaimed = 0;

  // ── TIER 1: Claimed professionals → match notification with dashboard link ──
  try {
    const claimedConditions = ["claim_status = 'claimed'", ...locationConditions];
    const { rows: claimedPros } = await pool.query(`
      SELECT id, first_name, last_name, city, province, designation, firm_name,
             COALESCE(enriched_email, email) AS email
      FROM scraped_cpas
      WHERE ${claimedConditions.join(' AND ')}
        AND COALESCE(enriched_email, email) IS NOT NULL
        AND COALESCE(enriched_email, email) != ''
        AND COALESCE(enriched_email, email) NOT IN (SELECT email FROM outreach_unsubscribes)
        AND NOT EXISTS (
          SELECT 1 FROM match_notifications mn
          WHERE mn.professional_id = scraped_cpas.id AND mn.sent_at > NOW() - INTERVAL '24 hours'
        )
      LIMIT 5
    `, locationParams);

    for (const prof of claimedPros) {
      let firstName = prof.first_name || '';
      let lastName = prof.last_name || '';
      if (firstName.includes(',') && !lastName) {
        const parts = firstName.split(',').map(s => s.trim());
        lastName = parts[0]; firstName = parts[1] || '';
      }
      const name = `${firstName} ${lastName}`.trim() || 'CPA';
      const profCity = prof.city || province || 'your area';
      const spec = specialty || 'accounting';

      const subject = `${name}, a business in ${profCity} is looking for a ${spec} CPA`;
      const html = `<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;background:#fff;padding:24px;">
        <div style="background:linear-gradient(135deg,#1e3a8a,#2563eb);padding:24px 32px;border-radius:8px 8px 0 0;">
          <h2 style="color:#fff;margin:0;font-size:20px;">CanadaAccountants</h2>
        </div>
        <div style="padding:24px 32px;border:1px solid #e5e7eb;border-top:none;border-radius:0 0 8px 8px;">
          <p style="font-size:15px;color:#111;">Hi ${firstName || 'there'},</p>
          <p style="font-size:15px;color:#333;line-height:1.7;">A business in ${profCity} searched CanadaAccountants for a <strong>${spec} CPA</strong> &mdash; your profile matched their criteria.</p>
          <p style="font-size:15px;color:#333;line-height:1.7;">Their contact details are available in your dashboard. Log in to view and respond.</p>
          <div style="text-align:center;margin:24px 0;">
            <a href="https://canadaaccountants.app/admin" style="display:inline-block;background:#2563eb;color:#fff;padding:14px 32px;border-radius:6px;text-decoration:none;font-weight:600;">View This Match &rarr;</a>
          </div>
          <p style="color:#999;font-size:11px;">CanadaAccountants.app<br><a href="https://canadaaccountants.app/unsubscribe?email=${encodeURIComponent(prof.email)}">Unsubscribe</a></p>
        </div>
      </div>`;

      try {
        await sendEmail({ to: prof.email, subject, html, from: OUTREACH_FROM });
        await pool.query(
          'INSERT INTO match_notifications (professional_id, search_event_id, searcher_city, searcher_specialty, searcher_type, email) VALUES ($1, $2, $3, $4, $5, $6)',
          [prof.id, event.id, city || null, specialty || null, 'business', prof.email]
        );
        sentClaimed++;
      } catch (e) {
        console.error(`[ClientSignal] Failed to send claimed notification to ${prof.email}:`, e.message);
      }
    }
    console.log(`[ClientSignal] Sent ${sentClaimed} claimed match notifications for event ${event.id}`);
  } catch (e) {
    console.error('[ClientSignal] Claimed query error:', e.message);
  }

  // ── TIER 2: Unclaimed professionals → claim to be introduced (existing logic) ──
  const unclaimedConditions = ["claim_status IS DISTINCT FROM 'claimed'", ...locationConditions];
  const { rows: professionals } = await pool.query(`
    SELECT id, first_name, last_name, city, province, designation, firm_name,
           COALESCE(enriched_email, email) AS email
    FROM scraped_cpas
    WHERE ${unclaimedConditions.join(' AND ')}
      AND COALESCE(enriched_email, email) IS NOT NULL
      AND COALESCE(enriched_email, email) != ''
      AND NOT EXISTS (
        SELECT 1 FROM signal_emails se
        WHERE se.professional_id = scraped_cpas.id AND se.sent_at > NOW() - INTERVAL '14 days'
      )
      AND COALESCE(enriched_email, email) NOT IN (SELECT email FROM outreach_unsubscribes)
    LIMIT 10
  `, locationParams);

  for (const prof of professionals) {
    let firstName = prof.first_name || '';
    let lastName = prof.last_name || '';
    if (firstName.includes(',') && !lastName) {
      const parts = firstName.split(',').map(s => s.trim());
      lastName = parts[0]; firstName = parts[1] || '';
    }
    const name = `${firstName} ${lastName}`.trim() || 'CPA';
    const profCity = prof.city || province || 'your area';
    const spec = specialty || 'accounting';

    const subject = `${name}, a business in ${profCity} just searched for a ${spec} CPA`;
    const html = `<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;background:#fff;padding:24px;">
      <div style="background:linear-gradient(135deg,#1e3a8a,#2563eb);padding:24px 32px;border-radius:8px 8px 0 0;">
        <h2 style="color:#fff;margin:0;font-size:20px;">CanadaAccountants</h2>
      </div>
      <div style="padding:24px 32px;border:1px solid #e5e7eb;border-top:none;border-radius:0 0 8px 8px;">
        <p style="font-size:15px;color:#111;">Hi ${firstName || 'there'},</p>
        <p style="font-size:15px;color:#333;line-height:1.7;">A business in ${profCity} searched CanadaAccountants for a <strong>${spec} CPA</strong> &mdash; your profile matched their criteria. We can&rsquo;t make the introduction until you claim your profile. Takes 30 seconds.</p>
        <div style="text-align:center;margin:24px 0;">
          <a href="https://canadaaccountants.app/profile?id=${prof.id}" style="display:inline-block;background:#2563eb;color:#fff;padding:14px 32px;border-radius:6px;text-decoration:none;font-weight:600;">Claim &amp; Get Introduced &rarr;</a>
        </div>
        <p style="color:#999;font-size:11px;">CanadaAccountants.app<br><a href="https://canadaaccountants.app/unsubscribe?email=${encodeURIComponent(prof.email)}">Unsubscribe</a></p>
      </div>
    </div>`;

    try {
      const result = await sendEmail({ to: prof.email, subject, html, from: OUTREACH_FROM });
      await pool.query(
        'INSERT INTO signal_emails (professional_id, search_event_id, email, subject, resend_id) VALUES ($1, $2, $3, $4, $5)',
        [prof.id, event.id, prof.email, subject, result?.id || null]
      );
      sentUnclaimed++;
    } catch (e) {
      console.error(`[ClientSignal] Failed to send to ${prof.email}:`, e.message);
    }
  }

  const totalSent = sentClaimed + sentUnclaimed;
  console.log(`[ClientSignal] Triggered ${totalSent} emails (${sentClaimed} claimed, ${sentUnclaimed} unclaimed) for search event ${event.id} (${city || province}, ${specialty})`);
  return { triggered: totalSent, claimed_notified: sentClaimed, unclaimed_notified: sentUnclaimed, professionals_matched: professionals.length, city, province, specialty };
}

// Auto-process: hook into search event logging
// This runs as background job after each search event is logged
async function processRecentSignals() {
  try {
    const { rows: recentEvents } = await pool.query(`
      SELECT se.* FROM search_events se
      WHERE se.timestamp > NOW() - INTERVAL '60 minutes'
        AND NOT EXISTS (
          SELECT 1 FROM signal_emails sig WHERE sig.search_event_id = se.id
        )
      ORDER BY se.timestamp DESC
      LIMIT 5
    `);
    for (const event of recentEvents) {
      await processClientSignal(event);
    }
  } catch (e) {
    console.error('[ClientSignal] Auto-process error:', e.message);
  }
}

// Run signal processor every 15 minutes
setInterval(() => processRecentSignals().catch(e => console.error('[ClientSignal]', e.message)), 15 * 60 * 1000);

app.get('/api/admin/signal-emails', async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT * FROM signal_emails ORDER BY sent_at DESC LIMIT 50'
    );
    res.json({ success: true, signals: rows, total: rows.length });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ── Founding Member Program ──
app.post('/api/admin/founding-members/flag', async (req, res) => {
  try {
    // 1. Find all claimed professionals
    const { rows: claimed } = await pool.query(
      `SELECT id, first_name, last_name, city, province, designation, COALESCE(enriched_email, email) AS email
       FROM scraped_cpas WHERE claim_status = 'claimed'`
    );

    let flagged = 0, emailed = 0;

    for (const p of claimed) {
      // 2. Set founding_member = TRUE
      await pool.query('UPDATE scraped_cpas SET founding_member = TRUE WHERE id = $1', [p.id]);
      flagged++;

      // 3. Skip if already emailed or no email
      if (!p.email) continue;
      const { rows: already } = await pool.query(
        'SELECT id FROM founding_member_emails WHERE professional_id = $1', [p.id]
      );
      if (already.length > 0) continue;

      // Resolve first name
      let firstName = p.first_name || '';
      let lastName = p.last_name || '';
      if (firstName.includes(',') && !lastName) {
        const parts = firstName.split(',').map(s => s.trim());
        lastName = parts[0];
        firstName = parts[1] || '';
      }
      if (!firstName) firstName = 'there';

      const designation = p.designation || 'CPA';
      const city = p.city || 'your city';

      const html = `<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;background:#fff;padding:24px;">
  <div style="background:linear-gradient(135deg,#1e3a8a,#2563eb);padding:24px 32px;border-radius:8px 8px 0 0;">
    <h2 style="color:#fff;margin:0;font-size:20px;">CanadaAccountants</h2>
  </div>
  <div style="padding:24px 32px;border:1px solid #e5e7eb;border-top:none;border-radius:0 0 8px 8px;">
    <p style="font-size:15px;color:#111;">Hi ${firstName},</p>
    <p style="font-size:15px;color:#333;line-height:1.7;">You were one of the first ${designation}s in ${city} to claim your profile on CanadaAccountants. We've added Founding Member status to your profile — you'll be permanently listed first in local search in your city. Your badge is now visible on your public profile.</p>
    <p style="font-size:15px;color:#333;">Thank you for being first.</p>
    <p style="color:#999;font-size:11px;">CanadaAccountants</p>
  </div>
</div>`;

      try {
        await sendEmail({
          to: p.email,
          subject: "You're a Founding Member of CanadaAccountants",
          html,
          from: OUTREACH_FROM
        });
        await pool.query(
          'INSERT INTO founding_member_emails (professional_id, email) VALUES ($1, $2)',
          [p.id, p.email]
        );
        emailed++;
      } catch (emailErr) {
        console.error(`[FoundingMember] Email failed for id=${p.id}:`, emailErr.message);
      }
    }

    res.json({ success: true, flagged, emailed, total_claimed: claimed.length });
  } catch (error) {
    console.error('[FoundingMember] Error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// A/B test tracking
app.post('/api/ab-test/track-load', async (req, res) => {
  try {
    const { variant, professional_id } = req.body;
    if (!variant || !['A', 'B'].includes(variant)) return res.status(400).json({ error: 'Invalid variant' });
    const { rows } = await pool.query(
      'INSERT INTO ab_test_results (variant, professional_id) VALUES ($1, $2) RETURNING id',
      [variant, professional_id || null]
    );
    res.json({ success: true, id: rows[0].id });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/ab-test/track-complete', async (req, res) => {
  try {
    const { id } = req.body;
    if (!id) return res.status(400).json({ error: 'Test ID required' });
    await pool.query(
      'UPDATE ab_test_results SET form_completed_at = NOW() WHERE id = $1',
      [id]
    );
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/admin/ab-test/results', async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT
        variant,
        COUNT(*) as loads,
        COUNT(form_completed_at) as completions,
        ROUND(COUNT(form_completed_at)::numeric / NULLIF(COUNT(*), 0) * 100, 1) as rate,
        MIN(page_load_at) as started_at
      FROM ab_test_results
      GROUP BY variant
      ORDER BY variant
    `);

    const startDate = rows.length > 0 ? new Date(rows[0].started_at) : new Date();
    const daysRunning = Math.ceil((Date.now() - startDate.getTime()) / (1000 * 60 * 60 * 24));

    let winner = null;
    if (daysRunning >= 14 && rows.length === 2) {
      winner = parseFloat(rows[0].rate) >= parseFloat(rows[1].rate) ? rows[0].variant : rows[1].variant;
    }

    res.json({ success: true, variants: rows, days_running: daysRunning, winner });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ── Match Notifications Admin ──
app.get('/api/admin/match-notifications', async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT * FROM match_notifications ORDER BY sent_at DESC LIMIT 50'
    );
    res.json({ success: true, notifications: rows, total: rows.length });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ── Dashboard Match Count (for claimed professionals) ──
app.get('/api/dashboard/matches', authenticateToken, async (req, res) => {
  try {
    const userId = req.user.userId;
    const { rows: prof } = await pool.query(
      'SELECT id FROM scraped_cpas WHERE claimed_by = $1', [userId]
    );
    if (prof.length === 0) return res.json({ success: true, matches: [], count: 0 });

    const { rows: matches } = await pool.query(
      `SELECT id, searcher_city, searcher_specialty, searcher_type, sent_at
       FROM match_notifications WHERE professional_id = $1 ORDER BY sent_at DESC LIMIT 20`,
      [prof[0].id]
    );
    res.json({ success: true, matches, count: matches.length });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// CAC re-engagement pool extraction — loads C1 recipients into C9 (CAC Re-engagement)
app.post('/api/admin/cac-pool-load', async (req, res) => {
  const execute = req.query.execute === 'true';
  const SOURCE_CAMPAIGN_IDS = [1];
  const TARGET_CAMPAIGN_ID = 9;

  try {
    const cohort = await pool.query(`
      SELECT DISTINCT ON (oe.recipient_email)
             oe.recipient_email,
             oe.recipient_name,
             oe.recipient_id
      FROM outreach_emails oe
      WHERE oe.campaign_id = ANY($1::int[])
        AND oe.status IN ('sent', 'delivered', 'opened', 'clicked', 'queued')
        AND oe.recipient_email NOT IN (SELECT email FROM outreach_unsubscribes)
        AND oe.recipient_email NOT IN (
          SELECT recipient_email FROM outreach_emails WHERE campaign_id = $2
        )
        AND oe.recipient_email NOT IN (
          SELECT email FROM cpa_profiles
        )
      ORDER BY oe.recipient_email, oe.sent_at DESC
    `, [SOURCE_CAMPAIGN_IDS, TARGET_CAMPAIGN_ID]);

    const sample = cohort.rows.slice(0, 5).map(r => ({
      email: r.recipient_email,
      name: r.recipient_name
    }));

    if (!execute) {
      return res.json({
        dry_run: true,
        cohort_count: cohort.rows.length,
        sample,
        message: `Would queue ${cohort.rows.length} recipients into campaign C${TARGET_CAMPAIGN_ID}. Pass ?execute=true to load.`
      });
    }

    let queued = 0;
    for (const r of cohort.rows) {
      const unsubToken = require('crypto').randomBytes(24).toString('hex');
      await pool.query(
        `INSERT INTO outreach_emails (campaign_id, recipient_type, recipient_id, recipient_email, recipient_name, status, unsubscribe_token, variant_index, sequence_number)
         VALUES ($1, 'cpa', $2, $3, $4, 'queued', $5, 0, 1)`,
        [TARGET_CAMPAIGN_ID, r.recipient_id, r.recipient_email, r.recipient_name, unsubToken]
      );
      queued++;
    }

    await pool.query(
      `UPDATE outreach_campaigns SET total_queued = COALESCE(total_queued, 0) + $2, updated_at = NOW() WHERE id = $1`,
      [TARGET_CAMPAIGN_ID, queued]
    );

    res.json({ success: true, queued, campaign_id: TARGET_CAMPAIGN_ID });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Lead status pipeline endpoints
const VALID_LEAD_STATUSES = ['new_lead', 'advisor_notified', 'advisor_accepted', 'client_contacted', 'won', 'lost'];

app.put('/api/admin/leads/:matchId/status', async (req, res) => {
  try {
    const { matchId } = req.params;
    const { lead_status, advisor_response, outcome, outcome_notes } = req.body;
    if (lead_status && !VALID_LEAD_STATUSES.includes(lead_status)) {
      return res.status(400).json({ error: `Invalid lead_status. Must be one of: ${VALID_LEAD_STATUSES.join(', ')}` });
    }
    const result = await pool.query(
      `UPDATE friction_matches SET
        lead_status = COALESCE($1, lead_status),
        advisor_response = COALESCE($2, advisor_response),
        outcome = COALESCE($3, outcome),
        outcome_notes = COALESCE($4, outcome_notes),
        status_updated_at = NOW()
       WHERE match_id = $5
       RETURNING *`,
      [lead_status || null, advisor_response || null, outcome || null, outcome_notes || null, matchId]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Match not found' });
    res.json({ success: true, match: result.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/admin/leads', async (req, res) => {
  try {
    const { status, limit = 100, offset = 0 } = req.query;
    const params = [];
    let where = '';
    if (status) {
      params.push(status);
      where = `WHERE fm.lead_status = $${params.length}`;
    }
    params.push(parseInt(limit), parseInt(offset));
    const result = await pool.query(
      `SELECT fm.*, fm.status_updated_at
       FROM friction_matches fm
       ${where}
       ORDER BY fm.status_updated_at DESC NULLS LAST, fm.match_id DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    res.json({ leads: result.rows, total: result.rows.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/admin/leads/funnel', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        lead_status,
        COUNT(*) AS count,
        COUNT(*) FILTER (WHERE status_updated_at >= NOW() - INTERVAL '7 days') AS this_week
      FROM friction_matches fm
      WHERE NOT EXISTS (SELECT 1 FROM sme_friction_requests r WHERE r.request_id = fm.request_id AND (r.contact_info->>'email' ILIKE 'arthur@%' OR r.contact_info->>'email' ILIKE 'arthur+%' OR r.contact_info->>'email' ILIKE '%negotiateandwin%' OR r.contact_info->>'email' ILIKE '%akrosfinancial%' OR r.contact_info->>'email' ILIKE '%@test.%' OR r.contact_info->>'email' ILIKE '%@testcpa%' OR r.contact_info->>'email' ILIKE '%@example.%'))
      GROUP BY lead_status
      ORDER BY ARRAY_POSITION(
        ARRAY['new_lead','advisor_notified','advisor_accepted','client_contacted','won','lost'],
        lead_status
      )
    `);
    const weekly = await pool.query(`
      SELECT
        DATE_TRUNC('week', COALESCE(status_updated_at, created_at)) AS week,
        lead_status,
        COUNT(*) AS count
      FROM friction_matches
      WHERE COALESCE(status_updated_at, created_at) >= NOW() - INTERVAL '8 weeks'
      GROUP BY 1, 2
      ORDER BY 1 DESC, 2
    `);
    res.json({ funnel: result.rows, weekly_breakdown: weekly.rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Hook comparison: CAC vs AI Bio campaigns
app.get('/api/admin/hook-comparison', async (req, res) => {
  try {
    const CAC_CAMPAIGNS = [9];
    const BIO_CAMPAIGNS = [8, 3, 5, 1];

    async function getCampaignMetrics(campaignIds, label) {
      const stats = await pool.query(`
        SELECT
          COUNT(*) FILTER (WHERE status IN ('sent','delivered','opened','clicked','bounced','unsubscribed')) AS sent,
          COUNT(*) FILTER (WHERE status IN ('opened','clicked')) AS opened,
          COUNT(*) FILTER (WHERE status = 'clicked') AS clicked,
          COUNT(*) FILTER (WHERE status = 'unsubscribed') AS unsubscribed,
          COUNT(*) FILTER (WHERE status = 'bounced') AS bounced
        FROM outreach_emails
        WHERE campaign_id = ANY($1)
      `, [campaignIds]);

      const claims = await pool.query(`
        SELECT COUNT(DISTINCT oe.recipient_email) AS claimed
        FROM outreach_emails oe
        WHERE oe.campaign_id = ANY($1)
          AND oe.status = 'clicked'
          AND (
            LOWER(oe.recipient_email) IN (SELECT LOWER(COALESCE(enriched_email, email)) FROM scraped_cpas WHERE claim_status = 'claimed')
            OR LOWER(oe.recipient_email) IN (SELECT LOWER(email) FROM cpa_profiles)
          )
      `, [campaignIds]);

      const s = stats.rows[0];
      const sent = parseInt(s.sent);
      const opened = parseInt(s.opened);
      const clicked = parseInt(s.clicked);
      const unsub = parseInt(s.unsubscribed);
      const claimed = parseInt(claims.rows[0].claimed);

      return {
        label,
        campaigns: campaignIds,
        sent,
        opened,
        open_rate: sent > 0 ? (opened / sent * 100).toFixed(1) + '%' : '0%',
        clicked,
        click_rate: sent > 0 ? (clicked / sent * 100).toFixed(1) + '%' : '0%',
        claimed,
        click_to_claim_rate: clicked > 0 ? (claimed / clicked * 100).toFixed(1) + '%' : '0%',
        unsubscribed: unsub,
        unsub_rate: sent > 0 ? (unsub / sent * 100).toFixed(1) + '%' : '0%'
      };
    }

    const cac = await getCampaignMetrics(CAC_CAMPAIGNS, 'CAC (financial argument)');
    const bio = await getCampaignMetrics(BIO_CAMPAIGNS, 'AI Bio (profile/technology)');

    res.json({
      comparison_date: new Date().toISOString(),
      cac_hook: cac,
      bio_hook: bio,
      verdict: parseFloat(cac.click_to_claim_rate) > parseFloat(bio.click_to_claim_rate)
        ? 'CAC outperforming AI Bio on click-to-claim'
        : parseFloat(cac.click_to_claim_rate) === parseFloat(bio.click_to_claim_rate)
          ? 'Equal performance'
          : 'AI Bio outperforming CAC on click-to-claim',
      confidence: {
        cac: (cac.sent >= 1000 && cac.clicked >= 50) ? 'HIGH' : 'LOW',
        bio: (bio.sent >= 1000 && bio.clicked >= 50) ? 'HIGH' : 'LOW',
        decision_ready: (cac.sent >= 1000 && cac.clicked >= 50 && bio.sent >= 1000 && bio.clicked >= 50) ? 'READY — act on these numbers' : 'WAIT — need more volume before deciding',
        cac_needs: cac.sent < 1000 ? `${1000 - cac.sent} more sends` : cac.clicked < 50 ? `${50 - cac.clicked} more clicks` : 'sufficient',
        bio_needs: bio.sent < 1000 ? `${1000 - bio.sent} more sends` : bio.clicked < 50 ? `${50 - bio.clicked} more clicks` : 'sufficient'
      }
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Fresh contact pool estimate (read-only)
app.get('/api/admin/fresh-pool-estimate', async (req, res) => {
  try {
    const fresh = await pool.query(`
      SELECT COUNT(*) AS total,
             COUNT(*) FILTER (WHERE province = 'ON') AS ontario,
             COUNT(*) FILTER (WHERE province = 'BC') AS bc,
             COUNT(*) FILTER (WHERE province = 'AB') AS alberta,
             COUNT(*) FILTER (WHERE province = 'QC') AS quebec
      FROM scraped_cpas s
      WHERE COALESCE(s.enriched_email, s.email) IS NOT NULL
        AND s.status != 'invalid'
        AND COALESCE(s.enriched_email, s.email) NOT IN (SELECT email FROM outreach_unsubscribes)
        AND COALESCE(s.enriched_email, s.email) NOT IN (
          SELECT DISTINCT recipient_email FROM outreach_emails
        )
    `);

    let validated = { valid: 0, invalid: 0, unvalidated: 0 };
    try {
      const v = await pool.query(`
        SELECT
          COUNT(*) FILTER (WHERE ev.status = 'valid') AS valid,
          COUNT(*) FILTER (WHERE ev.status = 'invalid') AS invalid,
          COUNT(*) FILTER (WHERE ev.status IS NULL) AS unvalidated
        FROM scraped_cpas s
        LEFT JOIN email_validations ev ON LOWER(ev.email) = LOWER(COALESCE(s.enriched_email, s.email))
        WHERE COALESCE(s.enriched_email, s.email) IS NOT NULL
          AND s.status != 'invalid'
          AND COALESCE(s.enriched_email, s.email) NOT IN (SELECT email FROM outreach_unsubscribes)
          AND COALESCE(s.enriched_email, s.email) NOT IN (
            SELECT DISTINCT recipient_email FROM outreach_emails
          )
      `);
      validated = { valid: parseInt(v.rows[0].valid), invalid: parseInt(v.rows[0].invalid), unvalidated: parseInt(v.rows[0].unvalidated) };
    } catch (e) { /* email_validations may not exist */ }

    res.json({
      fresh_contacts: parseInt(fresh.rows[0].total),
      by_province: {
        ON: parseInt(fresh.rows[0].ontario),
        BC: parseInt(fresh.rows[0].bc),
        AB: parseInt(fresh.rows[0].alberta),
        QC: parseInt(fresh.rows[0].quebec)
      },
      validation: validated,
      ready_to_send: validated.valid,
      needs_validation: validated.unvalidated,
      note: 'Read-only estimate. Use /api/admin/cac-pool-load to actually queue contacts.'
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Manual CRM enrollment for professionals who claimed before sequences were deployed
app.post('/api/admin/crm-enroll', async (req, res) => {
  try {
    const { professionalId, sequenceId } = req.query;
    if (!professionalId || !sequenceId) return res.status(400).json({ error: 'professionalId and sequenceId required' });
    const startStep = parseInt(req.query.startStep) || 0;
    await sequenceEngine.enroll(parseInt(professionalId), parseInt(sequenceId));
    if (startStep > 0) {
      const seq = await pool.query('SELECT steps FROM crm_sequences WHERE id = $1', [parseInt(sequenceId)]);
      const steps = typeof seq.rows[0].steps === 'string' ? JSON.parse(seq.rows[0].steps) : seq.rows[0].steps;
      const targetStep = steps[startStep];
      const nextSend = new Date();
      nextSend.setDate(nextSend.getDate() + (targetStep?.delay_days || 1));
      await pool.query(
        `UPDATE crm_sequence_enrollments SET current_step = $1, next_send_at = $2
         WHERE professional_id = $3 AND sequence_id = $4 AND platform = 'accountants'`,
        [startStep, nextSend, parseInt(professionalId), parseInt(sequenceId)]
      );
    }
    const row = await pool.query(`SELECT * FROM crm_sequence_enrollments WHERE professional_id = $1 AND sequence_id = $2 AND platform = 'accountants'`, [parseInt(professionalId), parseInt(sequenceId)]);
    res.json({ success: true, enrollment: row.rows[0] });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// CRM sequence diagnostic — check enrollment + send status
app.get('/api/admin/crm-diagnostic', async (req, res) => {
  try {
    const sequences = await pool.query(`SELECT id, name, trigger_status, active, (SELECT COUNT(*) FROM crm_sequence_enrollments e WHERE e.sequence_id = s.id AND e.completed_at IS NULL) AS active_enrollments, (SELECT COUNT(*) FROM crm_sequence_enrollments e WHERE e.sequence_id = s.id) AS total_enrollments FROM crm_sequences s WHERE platform = 'accountants' ORDER BY id`);
    const recentSends = await pool.query(`SELECT se.sequence_id, s.name, se.step_index, se.sent_at, se.recipient_email FROM crm_sequence_sends se JOIN crm_sequences s ON s.id = se.sequence_id WHERE se.sent_at > NOW() - INTERVAL '48 hours' ORDER BY se.sent_at DESC LIMIT 20`).catch(() => ({ rows: [] }));
    const enrollments = await pool.query(`SELECT e.id, e.professional_id, e.sequence_id, s.name, e.current_step, e.next_send_at, e.enrolled_at, e.completed_at FROM crm_sequence_enrollments e JOIN crm_sequences s ON s.id = e.sequence_id WHERE e.completed_at IS NULL ORDER BY e.enrolled_at DESC LIMIT 20`).catch(() => ({ rows: [] }));
    res.json({ sequences: sequences.rows, recent_sends: recentSends.rows, active_enrollments: enrollments.rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// 404 catch-all
app.use((req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// Custom error handler — returns JSON, hides internals on 500
app.use((err, req, res, next) => {
  console.error(`[ERROR] ${req.method} ${req.path}:`, err.message);
  if (res.headersSent) return next(err);
  const status = err.status || err.statusCode || 500;
  res.status(status).json({
    error: status === 500 ? 'Internal server error' : err.message
  });
});

// Sequence scheduler — every 15 minutes
setInterval(() => {
  console.log(`[Sequences] Scheduler tick at ${new Date().toISOString()}`);
  sequenceEngine.processScheduledSends().catch(err =>
    console.error('[Sequences] Scheduled send error:', err.message)
  );
}, 15 * 60 * 1000);

// Tax Season Campaign auto-launch: April 14, 2026 at 9 AM ET
cron.schedule('0 9 14 4 *', async () => {
  try {
    const { rows } = await pool.query("SELECT id FROM outreach_campaigns WHERE name = 'Tax Season CPA Campaign' AND status = 'scheduled'");
    if (rows.length > 0) {
      await outreachEngine.launchCampaign(rows[0].id);
      console.log('[Campaign] Tax Season CPA Campaign launched!');
    }
  } catch (e) { console.error('[Campaign] Tax season launch error:', e.message); }
}, { timezone: 'America/Toronto' });

// Tax Season Campaign auto-pause: April 28, 2026 at 6 PM ET
cron.schedule('0 18 28 4 *', async () => {
  try {
    await pool.query("UPDATE outreach_campaigns SET status = 'completed' WHERE name = 'Tax Season CPA Campaign'");
    console.log('[Campaign] Tax Season CPA Campaign ended (Apr 28)');
  } catch (e) { console.error('[Campaign] Tax season end error:', e.message); }
}, { timezone: 'America/Toronto' });

// =====================================================
// PIPELINE MONITOR — Cross-platform numbers
// collectPipelineMonitor() is the data source for the Numbers block of the
// 07:00 daily digest (services/daily-digest.js). It no longer emails on its own;
// the nine-a-day monitor schedule was retired 2026-09-07.
// =====================================================

const MONITOR_BACKENDS = [
  { name: 'ACC', url: 'https://canadaaccountants-backend-production-1d8f.up.railway.app' },
  { name: 'LAW', url: 'https://canadalawyers-backend-production.up.railway.app' },
  { name: 'INV', url: 'https://canadainvesting-backend-production.up.railway.app' },
];

const HOLIDAYS = ['2026-04-03', '2026-04-04', '2026-04-06'];

async function collectPipelineMonitor() {
  const https = require('https');
  const fetchJSON = (url) => new Promise((resolve) => {
    const req = https.get(url, { timeout: 10000 }, (res) => {
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => { try { resolve(JSON.parse(body)); } catch { resolve(null); } });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });

  const now = new Date();
  const dateStr = now.toLocaleDateString('en-US', { timeZone: 'America/Toronto', month: 'long', day: 'numeric', year: 'numeric' });

  let rows = '';
  let totalSent = 0, totalQueued = 0, totalConv = 0;
  let claimsParts = [];
  let totalClaimed = 0;
  let totalPaid = 0, totalMRR = 0, totalDemand = 0, totalMatched = 0, totalContacts7d = 0;
  const paidParts = [];
  // notes: heuristics that describe a known state (the deliberate dark state
  // reads as "0 active with N queued" every day). failures: a backend that
  // could not be read at all. Only failures reach the digest's Action block.
  const notes = [];
  const failures = [];
  const backends = [];
  let sentIsYesterday = true;

  for (const backend of MONITOR_BACKENDS) {
    try {
      const health = await fetchJSON(`${backend.url}/api/outreach/health`);
      if (!health) throw new Error('health endpoint unreachable or non-JSON');
      const camps = Array.isArray(health?.active_campaigns) ? health.active_campaigns : [];

      // The digest fires at 07:00, so "today so far" is always ~0. Backends that
      // expose sent_yesterday (ACC now; LAW/INV after the port) report that.
      const sent = health?.sent_yesterday ?? health?.sent_today ?? 0;
      if (health?.sent_yesterday == null) sentIsYesterday = false;
      const queued = health?.queued || 0;
      const bnc7d = health?.bounced_7d || 0;
      const active = camps.length;
      const conv = health?.outreach_converted || 0;

      const claimed = health?.total_claimed || 0;
      backends.push({ name: backend.name, ok: true, sent, queued, active });

      totalSent += sent;
      totalQueued += queued;
      totalConv += conv;
      totalClaimed += claimed;
      claimsParts.push(`${backend.name} ${claimed}`);
      const paid = health?.paid_subscribers || 0;
      const mrr = health?.monthly_revenue || 0;
      totalPaid += paid;
      totalMRR += mrr;
      paidParts.push(`${backend.name} ${paid}${paid > 0 ? ` ($${mrr})` : ''}`);
      totalDemand += health?.demand_submissions || 0;
      totalMatched += health?.matched_leads || 0;
      totalContacts7d += health?.contacts_7d || 0;

      if (active === 0 && queued > 0) notes.push(`${backend.name}: 0 active campaigns with ${queued} queued (dark state unless a campaign is meant to be live)`);
      else if (sent === 0 && queued > 0) notes.push(`${backend.name}: 0 sent with ${queued} queued and ${active} active campaign(s)`);

      rows += `<tr>
        <td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;font-weight:600;">${backend.name}</td>
        <td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;text-align:right;">${sent.toLocaleString()}</td>
        <td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;text-align:right;">${queued.toLocaleString()}</td>
        <td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;text-align:right;">${active}</td>
        <td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;text-align:right;">${bnc7d}</td>
        <td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;text-align:right;font-weight:600;color:#059669;">${conv}</td>
      </tr>`;
    } catch (e) {
      rows += `<tr><td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;" colspan="6">${backend.name}: ERROR — ${e.message}</td></tr>`;
      failures.push({ platform: backend.name, message: `health check failed: ${e.message}` });
      backends.push({ name: backend.name, ok: false, sent: 0, queued: 0, active: 0 });
    }
  }

  // Demand-side metrics (LAW only for now)
  let demandHtml = '';
  let lawRequests = [];
  try {
    const lawDemand = await fetchJSON('https://canadalawyers-backend-production.up.railway.app/api/admin/demand-attribution');
    const lawLeads = await fetchJSON('https://canadalawyers-backend-production.up.railway.app/api/admin/leads/funnel');
    if (lawDemand && lawDemand.requests) {
      const now24h = new Date(Date.now() - 24 * 60 * 60 * 1000);
      const now48h = new Date(Date.now() - 48 * 60 * 60 * 1000);
      const yesterday = lawDemand.requests.filter(r => new Date(r.created_at) > now24h);
      const dayBefore = lawDemand.requests.filter(r => new Date(r.created_at) > now48h && new Date(r.created_at) <= now24h);
      // Surfaced in the digest's Action block as LAW client requests until the
      // LAW digest feed (with name and province) is ported.
      lawRequests = yesterday.map(r => ({ request_id: r.request_id, pain_point: r.pain_point, created_at: r.created_at }));

      const bySource = {};
      for (const r of yesterday) {
        const src = r.utm_source ? (r.utm_source === 'google' ? 'gads' : r.utm_source) : (r.referrer ? 'organic' : 'direct');
        bySource[src] = (bySource[src] || 0) + 1;
      }
      const sourceBreakdown = Object.entries(bySource).map(([k, v]) => `${k}: ${v}`).join(', ') || 'none';
      const delta = yesterday.length - dayBefore.length;
      const deltaStr = delta > 0 ? `+${delta}` : delta === 0 ? '0' : `${delta}`;
      const withUtm = yesterday.filter(r => r.utm_source).length;

      const matchedCount = lawLeads?.funnel?.reduce((sum, f) => sum + parseInt(f.count || 0), 0) || 0;
      const thisWeekMatches = lawLeads?.weekly_breakdown?.filter(w => new Date(w.week) > new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)).reduce((s, w) => s + parseInt(w.count || 0), 0) || 0;

      // Weekday-aware zero-submissions alert.
      // Why: 48h-rolling false-fires every Mon (Sat+Sun are low/zero by baseline).
      // Fires only Tue-Fri, looking at the last 2 actual weekdays (skipping Sat/Sun).
      const todayDow = new Date().getDay(); // 0=Sun..6=Sat (UTC ≈ Toronto for cron fire times)
      if (todayDow >= 2 && todayDow <= 5) {
        const dayBuckets = {};
        for (const r of lawDemand.requests) {
          const d = new Date(r.created_at);
          const ageDays = Math.floor((Date.now() - d.getTime()) / 86400000);
          if (ageDays > 10) continue;
          const dow = d.getDay();
          if (dow === 0 || dow === 6) continue;
          const key = d.toISOString().slice(0, 10);
          dayBuckets[key] = (dayBuckets[key] || 0) + 1;
        }
        const lastTwoWeekdays = [];
        const cursor = new Date();
        cursor.setUTCDate(cursor.getUTCDate() - 1);
        while (lastTwoWeekdays.length < 2) {
          const dow = cursor.getDay();
          if (dow !== 0 && dow !== 6) lastTwoWeekdays.push(cursor.toISOString().slice(0, 10));
          cursor.setUTCDate(cursor.getUTCDate() - 1);
        }
        const allZero = lastTwoWeekdays.every(k => !dayBuckets[k]);
        if (allZero) {
          notes.push(`LAW demand: zero submissions on last 2 weekdays (${lastTwoWeekdays.join(', ')})`);
        }
      }

      demandHtml = `<div style="margin:0 0 16px;padding:14px 16px;background:#fefce8;border-left:4px solid #ca8a04;border-radius:0 6px 6px 0;font-size:13px;color:#854d0e;">
        <strong>Demand (LAW):</strong><br>
        Yesterday: ${yesterday.length} submissions (${sourceBreakdown}) | ${withUtm} UTM-attributed | delta: ${deltaStr} vs prior day<br>
        Matches: ${matchedCount} total | ${thisWeekMatches} this week | paid-pro alerts: ${yesterday.length > 0 ? 'active' : 'n/a'}
      </div>`;
    }
  } catch (e) { console.error('[Monitor] Demand metrics fetch error:', e.message); }

  // Check digest status
  let digestInfo = '';
  try {
    const digest = await fetchJSON(`${MONITOR_BACKENDS[0].url}/api/admin/digest-status`);
    if (digest?.running) {
      digestInfo = `<div style="margin:12px 0;padding:12px 16px;background:#eff6ff;border-radius:6px;font-size:13px;color:#1e40af;">Digest running: ${digest.sent}/${digest.total} sent, ${digest.errors} errors</div>`;
    } else if (digest?.lastRun) {
      digestInfo = `<div style="margin:12px 0;padding:12px 16px;background:#f0fdf4;border-radius:6px;font-size:13px;color:#166534;">Last digest: ${digest.sent}/${digest.total} sent (${new Date(digest.lastRun).toLocaleString('en-US', { timeZone: 'America/Toronto' })})</div>`;
    }
  } catch (e) { console.error('[Monitor] Failed to fetch digest status:', e.message); }

  const sentHeader = sentIsYesterday ? 'Sent yday' : 'Sent*';
  const sentFootnote = sentIsYesterday ? '' : `<p style="margin:0 0 12px;font-size:11px;color:#94a3b8;">* a backend without sent_yesterday reports today-so-far (07:00 fire), so this reads low until its digest feed is ported.</p>`;

  const html = `<div style="font-size:13px;">
      <p style="margin:0 0 8px;color:#64748b;">Pipeline numbers as of ${dateStr}</p>
      <table style="width:100%;border-collapse:collapse;margin-bottom:16px;">
        <tr style="background:#f1f5f9;">
          <th style="padding:8px 12px;text-align:left;font-size:12px;color:#475569;">Platform</th>
          <th style="padding:8px 12px;text-align:right;font-size:12px;color:#475569;">${sentHeader}</th>
          <th style="padding:8px 12px;text-align:right;font-size:12px;color:#475569;">Queued</th>
          <th style="padding:8px 12px;text-align:right;font-size:12px;color:#475569;">Active</th>
          <th style="padding:8px 12px;text-align:right;font-size:12px;color:#475569;">Bnc 7d</th>
          <th style="padding:8px 12px;text-align:right;font-size:12px;color:#475569;">Conv</th>
        </tr>
        ${rows}
        <tr style="background:#f8fafc;font-weight:700;">
          <td style="padding:8px 12px;">Total</td>
          <td style="padding:8px 12px;text-align:right;">${totalSent.toLocaleString()}</td>
          <td style="padding:8px 12px;text-align:right;">${totalQueued.toLocaleString()}</td>
          <td style="padding:8px 12px;text-align:right;" colspan="2"></td>
          <td style="padding:8px 12px;text-align:right;color:#059669;">${totalConv}</td>
        </tr>
      </table>
      <div style="margin:0 0 16px;padding:14px 16px;background:#f0fdf4;border-left:4px solid #059669;border-radius:0 6px 6px 0;font-size:14px;color:#166534;">
        <strong>Claims:</strong> ${claimsParts.join(' | ')} | Total ${totalClaimed} (${totalConv} outreach-attributed, ${Math.max(0, totalClaimed - totalConv)} direct)
      </div>
      <div style="margin:0 0 16px;padding:14px 16px;background:#eff6ff;border-left:4px solid #2563eb;border-radius:0 6px 6px 0;font-size:14px;color:#1e40af;">
        <strong>Revenue:</strong> ${paidParts.join(' | ')} → ${totalPaid} paid | $${totalMRR} MRR | ${totalDemand} demand submissions | ${totalMatched} matched | ${totalContacts7d} contacts (7d)
      </div>
      ${sentFootnote}
      ${demandHtml}
      ${digestInfo}
  </div>`;

  console.log(`[Monitor] collected — sent=${totalSent}, conv=${totalConv}, notes=${notes.length}, failures=${failures.length}`);
  return { html, notes, failures, backends, lawRequests, totals: { sent: totalSent, queued: totalQueued, conv: totalConv, claimed: totalClaimed, paid: totalPaid, mrr: totalMRR } };
}

// The one scheduled email: 07:00 America/Toronto, every day. Action block first,
// Numbers once, Quiet lines per platform; Monday edition adds the founder list.
// runWebhookHealthCheck is defined below (function hoisting makes it callable).
async function runDailyDigest(label) {
  console.log(`[DailyDigest] firing (${label}) at ${new Date().toISOString()}`);
  return dailyDigest.sendDailyDigest({
    pool,
    collectPipeline: collectPipelineMonitor,
    webhookCheck: runWebhookHealthCheck,
    founderDigest: buildFounderDigestHTML,
    breakerState: () => ({ zbConsecutiveErrors: outreachEngine.zbConsecutiveErrors })
  });
}

const monitorCronFire = (label) => {
  runDailyDigest(label).catch(e => console.error(`[DailyDigest] ${label} error:`, e.message));
};

cron.schedule('0 7 * * *', () => monitorCronFire('07:00 daily'), { timezone: 'America/Toronto' });

// Inbound mail polling cron (Section 4.0 of campaign brief v1.7). Polls
// arthur@negotiateandwin.com via IMAP every 5 minutes, dispatches platform-routed
// replies to /api/inbound on each backend. ACC hosts this single polling cron;
// LAW/INV/CBE only expose the /api/inbound receiver.
const inboundPoller = require('./services/inbound-poller');
cron.schedule('*/5 * * * *', () => {
  inboundPoller.pollOnce(pool).catch(e => console.error('[InboundPoller] uncaught:', e.message));
}, { timezone: 'America/Toronto' });

// Inbound classifier worker (Section 4.1 of campaign brief v1.7). Polls
// inbound_messages every 2 minutes and routes breakdown triggers to the auto-reply
// path. Auto-send gated by BREAKDOWN_AUTO_REPLY_ENABLED env var.
const inboundClassifier = require('./services/inbound-classifier');
cron.schedule('*/2 * * * *', () => {
  inboundClassifier.runOnce(pool).catch(e => console.error('[InboundClassifier] uncaught:', e.message));
}, { timezone: 'America/Toronto' });

// Deliverability gate (Section 4.5 of campaign brief v1.7). Every 30 min.
// Pauses platform if spam-complaint > 0.3% or hard-bounce > 2.0% over last 24h.
const deliverabilityGate = require('./services/deliverability-gate');
cron.schedule('*/30 * * * *', () => {
  deliverabilityGate.runOnce(pool).catch(e => console.error('[DeliverabilityGate] uncaught:', e.message));
}, { timezone: 'America/Toronto' });

// v2 supply sequence runner (Section 4.4). Every 5 min. Self-gates on
// V2_RUNNER_LAUNCH_READY=true so safe to wire before flag is flipped.
const sequenceRunnerV2 = require('./services/sequence-runner-v2');
cron.schedule('*/5 * * * *', () => {
  sequenceRunnerV2.runOnce(pool).catch(e => console.error('[SequenceRunnerV2] uncaught:', e.message));
}, { timezone: 'America/Toronto' });

// The 10:00 / 15:00 ET [INBOUND-SUMMARY] mails were folded into the 07:00 daily
// digest, which reads the same per-backend /api/inbound-summary feeds.

// Webhook endpoint health: hourly dual-check probe across all 4 backends.
// Why: a silent webhook regression (route changed, handler crashed, deploy stripped
// middleware) is invisible until sends start failing. The old probe POSTed unsigned
// {} and expected 200, which was wrong: an unsigned POST MUST get 401, otherwise
// anyone could forge email.bounced events and corrupt CRM state. The probe now does
// two checks per backend:
//   (a) GET  /api/webhooks/resend/health  → expect 200 + status in {healthy,warn,unknown}
//   (b) POST {} (unsigned) /api/webhooks/resend → expect 401 (signature guard intact)
// If (b) ever returns 200, that is the real critical failure: alert loudly.
// Resend retries failed deliveries via Svix for ~24h with exponential backoff.
const WEBHOOK_BACKENDS = [
  { name: 'ACC', base: 'https://canadaaccountants-backend-production-1d8f.up.railway.app' },
  { name: 'LAW', base: 'https://canadalawyers-backend-production.up.railway.app' },
  { name: 'INV', base: 'https://canadainvesting-backend-production.up.railway.app' },
  { name: 'CBE', base: 'https://canadabusinessexits-backend-production.up.railway.app' },
];

const PASSING_HEALTH_STATUSES = new Set(['healthy', 'warn', 'unknown']);

async function _fetchWithTimeout(url, opts = {}, ms = 10000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal });
  } finally {
    clearTimeout(t);
  }
}

async function _checkBackend(backend) {
  const failures = [];
  let critical = false;

  // (a) Health check
  try {
    const r = await _fetchWithTimeout(`${backend.base}/api/webhooks/resend/health`);
    let body = {};
    try { body = await r.json(); } catch (_) { /* non-JSON body */ }
    if (r.status !== 200) {
      failures.push(`${backend.name}: health HTTP ${r.status}`);
    } else if (!PASSING_HEALTH_STATUSES.has(body.status)) {
      const mins = body.minutes_since_last_event;
      failures.push(`${backend.name}: health status=${body.status} (last event ${mins != null ? mins + 'm ago' : 'never'})`);
    }
  } catch (e) {
    failures.push(`${backend.name}: health probe error: ${e.message}`);
  }

  // (b) Signature guard check: unsigned POST MUST be rejected
  try {
    const r = await _fetchWithTimeout(`${backend.base}/api/webhooks/resend`, {
      method: 'POST',
      // X-Webhook-Probe only changes how the target logs the rejection (info, not
      // error). It grants nothing: the request is unsigned and must still get 401.
      headers: { 'Content-Type': 'application/json', 'X-Webhook-Probe': 'signature-guard' },
      body: '{}',
    });
    if (r.status === 200) {
      critical = true;
      failures.push(`${backend.name}: CRITICAL: unsigned POST returned 200 (signature guard broken)`);
    } else if (r.status !== 401) {
      failures.push(`${backend.name}: signature guard HTTP ${r.status} (expected 401)`);
    }
  } catch (e) {
    failures.push(`${backend.name}: signature probe error: ${e.message}`);
  }

  return { failures, critical };
}

// Returns { failures, critical }. The hourly cron only logs; the 07:00 daily
// digest runs a fresh probe and lists any failure in its Action block (the
// former per-hour alert mail was one of the ~70 weekly platform emails).
async function runWebhookHealthCheck() {
  const allFailures = [];
  let anyCritical = false;
  for (const backend of WEBHOOK_BACKENDS) {
    const { failures, critical } = await _checkBackend(backend);
    if (critical) anyCritical = true;
    allFailures.push(...failures);
  }
  if (allFailures.length === 0) {
    console.log(`[WebhookHealth] all 4 backends healthy at ${new Date().toISOString()}`);
  } else {
    console.error(`[WebhookHealth] ${allFailures.length} issue(s)${anyCritical ? ' (CRITICAL)' : ''}: ${allFailures.join(' | ')}`);
  }
  return { failures: allFailures, critical: anyCritical };
}

cron.schedule('15 * * * *', () => {
  runWebhookHealthCheck().catch(e => console.error('[WebhookHealth] cron error:', e.message));
}, { timezone: 'America/Toronto' });

// Heartbeat: log every hour to confirm process is alive and crons are registered
setInterval(() => {
  console.log(`[Heartbeat] ACC alive at ${new Date().toISOString()}, uptime=${process.uptime().toFixed(0)}s`);
}, 60 * 60 * 1000);

console.log('[DailyDigest] scheduled: 07:00 America/Toronto daily (Monday edition carries the founder-outreach list)');

// CRM Intelligence — nightly at 3 AM ET (use setInterval every 24h with initial delay)
setTimeout(() => {
  crmIntelligence.runNightly().catch(err => console.error('[CRM:Intelligence] Nightly run error:', err.message));
  setInterval(() => {
    crmIntelligence.runNightly().catch(err => console.error('[CRM:Intelligence] Nightly run error:', err.message));
  }, 24 * 60 * 60 * 1000);
}, (() => { const now = new Date(); const next3am = new Date(); next3am.setHours(3, 0, 0, 0); if (next3am <= now) next3am.setDate(next3am.getDate() + 1); return next3am - now; })());

// =====================================================
// CRM API Routes
// =====================================================

app.get('/api/admin/crm/funnel', authenticateToken, requireAdmin, async (req, res) => {
  try { res.json({ success: true, ...(await crm.getFunnelWithConversions()) }); }
  catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

app.get('/api/admin/crm/dashboard', authenticateToken, requireAdmin, async (req, res) => {
  try { res.json({ success: true, ...(await crm.getDashboardStats()) }); }
  catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

app.get('/api/admin/crm/professionals/:id', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const data = await crm.getProfessional(parseInt(req.params.id));
    if (!data) return res.status(404).json({ success: false, error: 'Not found' });
    res.json({ success: true, professional: data });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

app.get('/api/admin/crm/professionals/:id/history', authenticateToken, requireAdmin, async (req, res) => {
  try { res.json({ success: true, history: await crm.getHistory(parseInt(req.params.id)) }); }
  catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

app.post('/api/admin/crm/professionals/:id/transition', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { to_status, metadata } = req.body;
    if (!to_status) return res.status(400).json({ success: false, error: 'to_status required' });
    const result = await crm.transition(parseInt(req.params.id), to_status, { triggeredBy: 'admin', metadata: metadata || {} });
    res.json({ success: true, ...result });
  } catch (err) { res.status(400).json({ success: false, error: err.message }); }
});

app.post('/api/admin/crm/professionals/:id/force-transition', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { to_status, metadata } = req.body;
    if (!to_status) return res.status(400).json({ success: false, error: 'to_status required' });
    const result = await crm.forceTransition(parseInt(req.params.id), to_status, { triggeredBy: 'admin', metadata: metadata || {} });
    res.json({ success: true, ...result });
  } catch (err) { res.status(400).json({ success: false, error: err.message }); }
});

app.get('/api/admin/crm/segment', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { crm_status, province, designation, has_email, tag, limit, offset } = req.query;
    const data = await crm.segment({
      crm_status: crm_status ? crm_status.split(',') : undefined,
      province, designation,
      hasEmail: has_email === 'true' ? true : has_email === 'false' ? false : undefined,
      tag, limit: parseInt(limit) || 100, offset: parseInt(offset) || 0
    });
    res.json({ success: true, ...data });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

app.post('/api/admin/crm/bulk/transition', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { ids, to_status, metadata } = req.body;
    if (!ids || !Array.isArray(ids) || !to_status) return res.status(400).json({ success: false, error: 'ids (array) and to_status required' });
    res.json({ success: true, ...(await crm.bulkTransition(ids, to_status, { triggeredBy: 'admin', metadata: metadata || {} })) });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

app.post('/api/admin/crm/bulk/tag', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { ids, tag } = req.body;
    if (!ids || !Array.isArray(ids) || !tag) return res.status(400).json({ success: false, error: 'ids (array) and tag required' });
    res.json({ success: true, ...(await crm.bulkTag(ids, tag)) });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

app.post('/api/admin/crm/professionals/:id/tags', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { tag } = req.body;
    if (!tag) return res.status(400).json({ success: false, error: 'tag required' });
    await crm.addTag(parseInt(req.params.id), tag);
    res.json({ success: true, tag });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

app.delete('/api/admin/crm/professionals/:id/tags/:tag', authenticateToken, requireAdmin, async (req, res) => {
  try { await crm.removeTag(parseInt(req.params.id), req.params.tag); res.json({ success: true }); }
  catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

app.post('/api/admin/crm/professionals/:id/notes', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { note } = req.body;
    if (!note) return res.status(400).json({ success: false, error: 'note required' });
    res.json({ success: true, note: await crm.addNote(parseInt(req.params.id), note, 'admin') });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

app.post('/api/admin/crm/backfill', authenticateToken, requireAdmin, async (req, res) => {
  try { res.json({ success: true, counts: await crm.backfill() }); }
  catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

// =====================================================
// Sequence API Routes (Phase 2)
// =====================================================

app.get('/api/admin/crm/sequences', authenticateToken, requireAdmin, async (req, res) => {
  try { res.json({ success: true, sequences: await sequenceEngine.getSequences() }); }
  catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

app.get('/api/admin/crm/sequences/:id', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const seq = await sequenceEngine.getSequence(parseInt(req.params.id));
    if (!seq) return res.status(404).json({ success: false, error: 'Not found' });
    const stats = await sequenceEngine.getSequenceStats(seq.id);
    res.json({ success: true, sequence: seq, stats });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

app.post('/api/admin/crm/sequences', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { name, description, trigger_status, steps, active } = req.body;
    if (!name || !steps) return res.status(400).json({ success: false, error: 'name and steps required' });
    const seq = await sequenceEngine.createSequence({ name, description, triggerStatus: trigger_status, steps, active });
    res.json({ success: true, sequence: seq });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

app.put('/api/admin/crm/sequences/:id', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { name, description, trigger_status, steps, active } = req.body;
    const seq = await sequenceEngine.updateSequence(parseInt(req.params.id), { name, description, triggerStatus: trigger_status, steps, active });
    if (!seq) return res.status(404).json({ success: false, error: 'Not found' });
    res.json({ success: true, sequence: seq });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

app.post('/api/admin/crm/sequences/:id/enroll', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { professional_id, professional_ids } = req.body;
    if (professional_ids && Array.isArray(professional_ids)) {
      const result = await sequenceEngine.bulkEnroll(professional_ids, parseInt(req.params.id));
      return res.json({ success: true, ...result });
    }
    if (!professional_id) return res.status(400).json({ success: false, error: 'professional_id required' });
    const enrollment = await sequenceEngine.enroll(professional_id, parseInt(req.params.id));
    res.json({ success: true, enrollment });
  } catch (err) { res.status(400).json({ success: false, error: err.message }); }
});

app.post('/api/admin/crm/sequences/:id/unenroll', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { professional_id, reason } = req.body;
    if (!professional_id) return res.status(400).json({ success: false, error: 'professional_id required' });
    await sequenceEngine.unenroll(professional_id, parseInt(req.params.id), reason || 'manual');
    res.json({ success: true });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

app.get('/api/admin/crm/sequences/:id/enrollments', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { limit, offset } = req.query;
    const enrollments = await sequenceEngine.getActiveEnrollments({
      sequenceId: parseInt(req.params.id), limit: parseInt(limit) || 50, offset: parseInt(offset) || 0
    });
    res.json({ success: true, enrollments });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

app.post('/api/admin/crm/sequences/process', authenticateToken, requireAdmin, async (req, res) => {
  try {
    await sequenceEngine.processScheduledSends();
    res.json({ success: true, message: 'Sequence processing triggered' });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

// =====================================================
// Intelligence API Routes (Phase 4)
// =====================================================

app.post('/api/admin/crm/intelligence/run', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const results = await crmIntelligence.runNightly();
    res.json({ success: true, ...results });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

app.get('/api/admin/crm/intelligence/engagement', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const distribution = await crmIntelligence.getEngagementDistribution();
    const top = await crmIntelligence.getTopEngaged(parseInt(req.query.limit) || 25);
    res.json({ success: true, distribution, topEngaged: top });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

app.get('/api/admin/crm/intelligence/churn', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const atRisk = await crmIntelligence.getChurnRisk(parseInt(req.query.min_risk) || 50);
    res.json({ success: true, atRisk });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

app.get('/api/admin/crm/intelligence/bounce-report', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const check = await crmIntelligence.checkBounceCluster({ windowHours: parseInt(req.query.hours) || 48 });
    const domains = await crmIntelligence.getBounceReport(parseInt(req.query.hours) || 48);
    res.json({ success: true, ...check, domains });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

// ==================== BULK BIO GENERATION ====================
