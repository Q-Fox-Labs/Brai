-- ABOUTME: Разрешает нескольким владельцам обслуживаться одним доверенным Telegram gateway.
-- ABOUTME: Старые подключения сохраняют эксклюзивность. Адреса каналов и исторические версии сохраняются.
ALTER TABLE channels.channel_connections
 ADD COLUMN IF NOT EXISTS shared_gateway boolean NOT NULL DEFAULT false;
ALTER TABLE channels.channel_versions
 ADD COLUMN IF NOT EXISTS gateway_managed boolean NOT NULL DEFAULT false;

CREATE UNIQUE INDEX IF NOT EXISTS channel_connections_owner_source_bot ON channels.channel_connections (owner_id, source_id, bot_id);
CREATE UNIQUE INDEX IF NOT EXISTS channel_connections_owner_bot ON channels.channel_connections (owner_id, bot_id);
CREATE UNIQUE INDEX IF NOT EXISTS channel_connections_legacy_source ON channels.channel_connections (source_id) WHERE NOT shared_gateway;
CREATE UNIQUE INDEX IF NOT EXISTS channel_connections_legacy_bot ON channels.channel_connections (bot_id) WHERE NOT shared_gateway;

ALTER TABLE channels.channel_connections
 DROP CONSTRAINT IF EXISTS channel_connections_source_id_key,
 DROP CONSTRAINT IF EXISTS channel_connections_bot_id_key;

COMMENT ON COLUMN channels.channel_connections.shared_gateway IS
 'Подключение создано из проверенного Root gateway и разделяет его bot/source с другими владельцами';
COMMENT ON COLUMN channels.channel_connections.source_id IS
 'Подтверждённый источник входа в области владельца; прежние подключения эксклюзивны';
COMMENT ON COLUMN channels.channel_versions.gateway_managed IS
 'Версия создана проверенным Root gateway; ручная публикация завершает автоматическое добавление актёров';
