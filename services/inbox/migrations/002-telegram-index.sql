ALTER TABLE inbox.inbox ADD COLUMN IF NOT EXISTS external_reply_to_id text;

CREATE TABLE IF NOT EXISTS inbox.telegram_delivery_receipts (
    owner_id text NOT NULL,
    operation_id text NOT NULL,
    receipt_ref text NOT NULL,
    message_id uuid NOT NULL,
    revision integer NOT NULL,
    request_hash text NOT NULL CHECK (request_hash ~ '^[a-f0-9]{64}$'),
    receipt jsonb NOT NULL,
    telegram jsonb NOT NULL,
    PRIMARY KEY (owner_id, operation_id),
    UNIQUE (owner_id, receipt_ref),
    UNIQUE (owner_id, message_id, revision),
    FOREIGN KEY (owner_id, message_id, revision)
      REFERENCES inbox.inbox_revisions (owner_id, message_id, revision)
);

CREATE TABLE IF NOT EXISTS inbox.telegram_messages (
    owner_id text NOT NULL,
    bot_id text NOT NULL,
    chat_id text NOT NULL,
    thread_key text NOT NULL,
    telegram_message_id text NOT NULL,
    message_id uuid NOT NULL,
    first_revision integer NOT NULL,
    delivery_operation_id text,
    PRIMARY KEY (owner_id, bot_id, chat_id, thread_key, telegram_message_id),
    FOREIGN KEY (owner_id, message_id, first_revision)
      REFERENCES inbox.inbox_revisions (owner_id, message_id, revision),
    FOREIGN KEY (owner_id, delivery_operation_id)
      REFERENCES inbox.telegram_delivery_receipts (owner_id, operation_id)
);

COMMENT ON TABLE inbox.telegram_messages IS 'Owner and native address bind Telegram IDs to immutable Inbox messages.';
COMMENT ON TABLE inbox.telegram_delivery_receipts IS 'Confirmed deliveries accepted from the trusted Telegram delivery owner.';
COMMENT ON COLUMN inbox.telegram_messages.thread_key IS 'Empty string is the exact unthreaded address, never a wildcard.';
REVOKE ALL ON ALL TABLES IN SCHEMA inbox FROM PUBLIC;
