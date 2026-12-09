CREATE SCHEMA IF NOT EXISTS inbox;
REVOKE ALL ON SCHEMA inbox FROM PUBLIC;

CREATE TABLE IF NOT EXISTS inbox.inbox (
    owner_id text NOT NULL,
    id uuid NOT NULL,
    source_id text NOT NULL,
    channel_id uuid NOT NULL,
    direction text NOT NULL CHECK (direction IN ('incoming', 'outgoing')),
    material_id text NOT NULL,
    conversation_id text NOT NULL,
    address jsonb NOT NULL,
    reply_to_message_id uuid,
    PRIMARY KEY (owner_id, id),
    UNIQUE (owner_id, channel_id, source_id, direction, material_id),
    FOREIGN KEY (owner_id, reply_to_message_id) REFERENCES inbox.inbox (owner_id, id)
);

CREATE TABLE IF NOT EXISTS inbox.inbox_revisions (
    owner_id text NOT NULL,
    message_id uuid NOT NULL,
    revision integer NOT NULL CHECK (revision > 0),
    source_id text NOT NULL,
    event_id text NOT NULL,
    packet_id uuid NOT NULL,
    received_at timestamptz NOT NULL,
    request_hash text NOT NULL CHECK (request_hash ~ '^[a-f0-9]{64}$'),
    body jsonb NOT NULL,
    PRIMARY KEY (owner_id, message_id, revision),
    UNIQUE (owner_id, packet_id),
    UNIQUE (owner_id, source_id, event_id),
    FOREIGN KEY (owner_id, message_id) REFERENCES inbox.inbox (owner_id, id)
);

CREATE TABLE IF NOT EXISTS inbox.inbox_artifacts (
    owner_id text NOT NULL,
    message_id uuid NOT NULL,
    revision integer NOT NULL,
    position integer NOT NULL CHECK (position >= 0),
    artifact_id uuid NOT NULL,
    filename text NOT NULL,
    mime_type text NOT NULL,
    caption text,
    PRIMARY KEY (owner_id, message_id, revision, position),
    FOREIGN KEY (owner_id, message_id, revision)
      REFERENCES inbox.inbox_revisions (owner_id, message_id, revision)
);

CREATE TABLE IF NOT EXISTS inbox.inbox_operations (
    owner_id text NOT NULL,
    operation_id text NOT NULL,
    request_hash text NOT NULL CHECK (request_hash ~ '^[a-f0-9]{64}$'),
    message_id uuid NOT NULL,
    revision integer NOT NULL,
    receipt jsonb NOT NULL,
    PRIMARY KEY (owner_id, operation_id),
    FOREIGN KEY (owner_id, message_id, revision)
      REFERENCES inbox.inbox_revisions (owner_id, message_id, revision)
);

CREATE INDEX IF NOT EXISTS inbox_reply_lookup ON inbox.inbox (owner_id, reply_to_message_id)
WHERE reply_to_message_id IS NOT NULL;

COMMENT ON TABLE inbox.inbox IS 'Logical messages with immutable owner, route and reply identity.';
COMMENT ON TABLE inbox.inbox_revisions IS 'Immutable snapshots of received material. The highest revision is current.';
COMMENT ON TABLE inbox.inbox_artifacts IS 'Ordered artifact references. Artifact bytes belong to Artifacts.';
COMMENT ON TABLE inbox.inbox_operations IS 'Durable write receipts. No TTL or deletion of replay evidence.';
REVOKE ALL ON ALL TABLES IN SCHEMA inbox FROM PUBLIC;
