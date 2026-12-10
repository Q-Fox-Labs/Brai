-- ABOUTME: Реестр событий, исходных утверждений, запросов и доставок одного профиля.
-- ABOUTME: Роли приложения ограничены политиками строк на уровне БД.
CREATE SCHEMA IF NOT EXISTS timeline;
CREATE TABLE IF NOT EXISTS timeline.sys_sources (
  id smallint PRIMARY KEY, code text UNIQUE NOT NULL, title text NOT NULL, reader text NOT NULL
);
COMMENT ON TABLE timeline.sys_sources IS 'Стабильные адреса системных первоисточников';
COMMENT ON COLUMN timeline.sys_sources.id IS 'Короткий публичный ID источника';
COMMENT ON COLUMN timeline.sys_sources.code IS 'Неизменяемый системный код';
COMMENT ON COLUMN timeline.sys_sources.title IS 'Отображаемое название источника';
COMMENT ON COLUMN timeline.sys_sources.reader IS 'Инструмент чтения исходного объекта';
INSERT INTO timeline.sys_sources VALUES (1,'dialogues','Диалоги','dialogues_exchange/dialogue_get'),(2,'diary','Дневник','diary_get') ON CONFLICT DO NOTHING;
DO $$ BEGIN
  IF (SELECT count(*) FROM timeline.sys_sources WHERE (id,code,reader) IN ((1,'dialogues','dialogues_exchange/dialogue_get'),(2,'diary','diary_get'))) <> 2 THEN
    RAISE EXCEPTION 'TIMELINE_SOURCE_CONFLICT';
  END IF;
END $$;
CREATE TABLE IF NOT EXISTS timeline.events(
  owner text NOT NULL, event_id uuid NOT NULL, source_id smallint NOT NULL REFERENCES timeline.sys_sources, ref text NOT NULL,
  mention text NOT NULL, creation_hash text NOT NULL, revision integer NOT NULL CHECK(revision>0),
  withdrawn boolean NOT NULL DEFAULT false, document jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(owner,event_id), UNIQUE(owner,source_id,ref,mention),
  CHECK (char_length(document->>'title') BETWEEN 1 AND 50 AND char_length(document->>'description') <= 400),
  CHECK ((document->>'importance')::int BETWEEN 0 AND 3)
);
CREATE INDEX IF NOT EXISTS timeline_words ON timeline.events USING gin(to_tsvector('russian', (document->>'title') || ' ' || (document->>'description')));
CREATE TABLE IF NOT EXISTS timeline.commands(
  owner text NOT NULL, request_id text NOT NULL, hash text NOT NULL, receipt jsonb NOT NULL, PRIMARY KEY(owner, request_id)
);
CREATE TABLE IF NOT EXISTS timeline.recipients(
  owner text NOT NULL, thread text NOT NULL, instance text NOT NULL, first_seen timestamptz NOT NULL DEFAULT now(),
  last_seen timestamptz NOT NULL DEFAULT now(), accepted bigint NOT NULL DEFAULT 0,
  PRIMARY KEY(owner, thread, instance)
);
CREATE TABLE IF NOT EXISTS timeline.deliveries(
  owner text NOT NULL, thread text NOT NULL, instance text NOT NULL, turn_id text NOT NULL, request_id text NOT NULL,
  delivery_id uuid NOT NULL, seq bigint GENERATED ALWAYS AS IDENTITY, snapshot jsonb NOT NULL, reply jsonb NOT NULL,
  PRIMARY KEY(owner,thread,instance,request_id), UNIQUE(owner,thread,instance,delivery_id),
  FOREIGN KEY(owner,thread,instance) REFERENCES timeline.recipients
);
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['events','commands','recipients','deliveries'] LOOP
    EXECUTE format('ALTER TABLE timeline.%I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('ALTER TABLE timeline.%I FORCE ROW LEVEL SECURITY',t);
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='timeline' AND tablename=t AND policyname='own') THEN
      EXECUTE format('CREATE POLICY own ON timeline.%I USING(owner=current_setting(''timeline.owner'',true)) WITH CHECK(owner=current_setting(''timeline.owner'',true))',t);
    END IF;
  END LOOP;
END $$;
