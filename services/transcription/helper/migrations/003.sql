-- ABOUTME: Сохраняет общий эпизод отказа Groq отдельно от пользовательских настроек.
-- ABOUTME: NULL до первого вызова, true при отказе, false после восстановления.
ALTER TABLE transcription.settings ADD COLUMN groq_unavailable boolean;
