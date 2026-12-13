-- ABOUTME: Выбирает один запрос для отчёта об общем отказе Groq на всю установку.
-- ABOUTME: Не сохраняет владельца, текст или идентификатор голосового сообщения.
CREATE TABLE IF NOT EXISTS transcription.groq_status(
 singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
 unavailable boolean NOT NULL DEFAULT false
);
COMMENT ON TABLE transcription.groq_status IS 'Состояние общего эпизода отказа Groq до следующего успешного распознавания';
COMMENT ON COLUMN transcription.groq_status.singleton IS 'Единственная запись всей установки';
COMMENT ON COLUMN transcription.groq_status.unavailable IS 'Первому запросу с отказом поручено зарегистрировать эпизод';
INSERT INTO transcription.groq_status(singleton) VALUES(true) ON CONFLICT DO NOTHING;
INSERT INTO transcription.migrations(version) VALUES(3) ON CONFLICT DO NOTHING;
