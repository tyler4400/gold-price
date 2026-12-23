-- Alert subscription versioning, transactional outbox, atomic UTC daily budget, and Resend webhook deduplication.

ALTER TABLE subscribers ADD COLUMN subscription_version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE subscribers ADD COLUMN suppressed_reason TEXT;
ALTER TABLE subscribers ADD COLUMN transient_bounce_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE subscribers ADD COLUMN last_delivered_event_at TEXT;
ALTER TABLE subscribers ADD COLUMN last_transient_bounce_at TEXT;
ALTER TABLE subscribers ADD COLUMN last_auth_mail_at TEXT;
ALTER TABLE subscribers ADD COLUMN last_auth_message_id TEXT;
ALTER TABLE subscribers ADD COLUMN auth_mail_day TEXT;
ALTER TABLE subscribers ADD COLUMN auth_mail_day_count INTEGER NOT NULL DEFAULT 0;

CREATE UNIQUE INDEX subscribers_verification_token_hash_idx
  ON subscribers (verification_token_hash)
  WHERE verification_token_hash IS NOT NULL;

ALTER TABLE alert_rules ADD COLUMN rule_version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE alert_rules ADD COLUMN auto_paused_reason TEXT;

CREATE INDEX alert_rules_item_enabled_idx
  ON alert_rules (item_key, enabled);

CREATE TABLE email_messages (
  id TEXT PRIMARY KEY NOT NULL,
  tag_id TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('confirm', 'manage', 'alert')),
  subscriber_id TEXT NOT NULL REFERENCES subscribers(id) ON DELETE CASCADE,
  rule_id TEXT REFERENCES alert_rules(id) ON DELETE SET NULL,
  subscription_version INTEGER NOT NULL,
  rule_version INTEGER,
  notification_date TEXT,
  price_date TEXT,
  price_fetched_at TEXT,
  payload_json TEXT,
  signing_key_fp TEXT,
  unsubscribe_issued_at_ms INTEGER,
  dispatch_status TEXT NOT NULL DEFAULT 'pending' CHECK (dispatch_status IN (
    'pending',
    'sending',
    'accepted',
    'failed',
    'cancelled',
    'expired',
    'budget_exhausted',
    'dead_letter'
  )),
  provider_attempted INTEGER NOT NULL DEFAULT 0 CHECK (provider_attempted IN (0, 1)),
  lease_id TEXT,
  lease_until TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  last_error TEXT,
  resend_email_id TEXT UNIQUE,
  delivery_status TEXT CHECK (delivery_status IS NULL OR delivery_status IN (
    'sent',
    'delivered',
    'delivery_delayed',
    'bounced',
    'complained',
    'failed',
    'suppressed'
  )),
  last_event_at TEXT,
  budget_utc_day TEXT,
  budget_bucket TEXT CHECK (budget_bucket IS NULL OR budget_bucket IN ('auth', 'alert')),
  budget_reserved INTEGER NOT NULL DEFAULT 0 CHECK (budget_reserved IN (0, 1)),
  budget_refunded INTEGER NOT NULL DEFAULT 0 CHECK (budget_refunded IN (0, 1)),
  exhausted_utc_day TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- At most one active or provider-attempted alert outbox row per rule per Shanghai date.
-- Any row with provider_attempted = 1 locks the daily slot across all terminal statuses to prevent
-- duplicate sends and allow late webhooks to transition back to accepted without unique conflicts.
CREATE UNIQUE INDEX email_messages_active_alert_idx
  ON email_messages (rule_id, notification_date)
  WHERE kind = 'alert'
    AND (
      dispatch_status IN ('pending', 'sending', 'accepted')
      OR provider_attempted = 1
    );

CREATE INDEX email_messages_dispatch_idx
  ON email_messages (dispatch_status, next_attempt_at, lease_until);

CREATE INDEX email_messages_subscriber_idx
  ON email_messages (subscriber_id, created_at);

CREATE TABLE email_daily_budget (
  utc_day TEXT NOT NULL,
  bucket TEXT NOT NULL CHECK (bucket IN ('auth', 'alert')),
  used INTEGER NOT NULL DEFAULT 0 CHECK (used >= 0),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (utc_day, bucket)
);

CREATE TABLE webhook_events (
  svix_id TEXT PRIMARY KEY NOT NULL,
  event_type TEXT NOT NULL,
  resend_email_id TEXT,
  tag_id TEXT,
  bounce_type TEXT,
  event_created_at TEXT,
  applied INTEGER NOT NULL DEFAULT 0 CHECK (applied IN (0, 1)),
  applied_token TEXT,
  received_at TEXT NOT NULL
);

CREATE INDEX webhook_events_pending_idx
  ON webhook_events (applied, resend_email_id, tag_id);
