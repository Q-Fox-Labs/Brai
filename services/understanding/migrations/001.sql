-- ABOUTME: Создаёт журнал владельца Понимания и проверенные представления файлов.
-- ABOUTME: Результат и сообщение о завершении фиксируются одним изменением.
CREATE SCHEMA IF NOT EXISTS understanding;
REVOKE ALL ON SCHEMA understanding FROM PUBLIC;

CREATE TABLE IF NOT EXISTS understanding.runs (
    operation_id text PRIMARY KEY,
    owner_id text NOT NULL,
    result_ref uuid NOT NULL UNIQUE,
    input_digest text NOT NULL,
    input jsonb NOT NULL,
    model_policy jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    next_run_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    last_failure text,
    checkpoint jsonb NOT NULL DEFAULT '{}'::jsonb,
    outcome text CHECK (outcome IN ('succeeded','failed','unknown')),
    ready_result jsonb,
    result jsonb,
    CHECK ((outcome IS NULL) = (result IS NULL))
);
COMMENT ON TABLE understanding.runs IS 'Вход владельца, текущая операция, неизменяемый результат и сообщение JetStream.';
CREATE INDEX IF NOT EXISTS runs_ready_idx ON understanding.runs (next_run_at, operation_id) WHERE outcome IS NULL;
CREATE INDEX IF NOT EXISTS runs_owner_result_idx ON understanding.runs (owner_id, result_ref);

CREATE TABLE IF NOT EXISTS understanding.representations (
    owner_id text NOT NULL,
    packet_id uuid NOT NULL,
    input_hash text NOT NULL,
    attachment_id uuid NOT NULL,
    content jsonb NOT NULL,
    PRIMARY KEY (owner_id, packet_id, input_hash, attachment_id)
);
COMMENT ON TABLE understanding.representations IS 'Подтверждённые результаты извлечения из одного immutable артефакта и исходного пакета.';

CREATE TABLE IF NOT EXISTS understanding.outbox (
    operation_id text NOT NULL REFERENCES understanding.runs(operation_id),
    stage text NOT NULL CHECK (stage IN ('ready','terminal')),
    event jsonb NOT NULL,
    next_publish_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    published_at timestamptz,
    PRIMARY KEY (operation_id, stage)
);
COMMENT ON TABLE understanding.outbox IS 'Неизменяемые сообщения о готовности представления и результате обработки.';
CREATE INDEX IF NOT EXISTS outbox_ready_idx ON understanding.outbox (next_publish_at, operation_id, stage) WHERE published_at IS NULL;
