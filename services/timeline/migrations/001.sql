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
COMMENT ON TABLE timeline.events IS 'События одного личного профиля';
COMMENT ON COLUMN timeline.events.owner IS 'Ключ владельца и профиля';
COMMENT ON COLUMN timeline.events.event_id IS 'Устойчивый ID события';
COMMENT ON COLUMN timeline.events.source_id IS 'Короткий код источника';
COMMENT ON COLUMN timeline.events.ref IS 'ID исходной записи';
COMMENT ON COLUMN timeline.events.mention IS 'Ключ утверждения внутри источника';
COMMENT ON COLUMN timeline.events.creation_hash IS 'Хеш первичного утверждения';
COMMENT ON COLUMN timeline.events.revision IS 'Номер редакции';
COMMENT ON COLUMN timeline.events.withdrawn IS 'Запись отозвана';
COMMENT ON COLUMN timeline.events.document IS 'Карточка события';
COMMENT ON COLUMN timeline.events.created_at IS 'Время создания';
COMMENT ON COLUMN timeline.events.updated_at IS 'Время последней правки';
COMMENT ON TABLE timeline.commands IS 'Квитанции команд записи';
COMMENT ON COLUMN timeline.commands.owner IS 'Ключ владельца и профиля';
COMMENT ON COLUMN timeline.commands.request_id IS 'Ключ повтора команды';
COMMENT ON COLUMN timeline.commands.hash IS 'Хеш аргументов';
COMMENT ON COLUMN timeline.commands.receipt IS 'Результат операции';
COMMENT ON TABLE timeline.recipients IS 'Получатели контекста отдельных тредов';
COMMENT ON COLUMN timeline.recipients.owner IS 'Ключ владельца и профиля';
COMMENT ON COLUMN timeline.recipients.thread IS 'Тред получателя';
COMMENT ON COLUMN timeline.recipients.instance IS 'Экземпляр контекста';
COMMENT ON COLUMN timeline.recipients.first_seen IS 'Первое обращение';
COMMENT ON COLUMN timeline.recipients.last_seen IS 'Последнее обращение';
COMMENT ON COLUMN timeline.recipients.accepted IS 'Последняя подтверждённая версия';
COMMENT ON TABLE timeline.deliveries IS 'Воспроизводимые выдачи по ходам';
COMMENT ON COLUMN timeline.deliveries.owner IS 'Ключ владельца и профиля';
COMMENT ON COLUMN timeline.deliveries.thread IS 'Тред получателя';
COMMENT ON COLUMN timeline.deliveries.instance IS 'Экземпляр контекста';
COMMENT ON COLUMN timeline.deliveries.turn_id IS 'Устойчивый ID хода';
COMMENT ON COLUMN timeline.deliveries.request_id IS 'Ключ повтора выдачи';
COMMENT ON COLUMN timeline.deliveries.delivery_id IS 'Квитанция выдачи';
COMMENT ON COLUMN timeline.deliveries.seq IS 'Порядковая версия';
COMMENT ON COLUMN timeline.deliveries.snapshot IS 'Видимые слои на момент выдачи';
COMMENT ON COLUMN timeline.deliveries.reply IS 'Подготовленный ответ для воспроизведения';
