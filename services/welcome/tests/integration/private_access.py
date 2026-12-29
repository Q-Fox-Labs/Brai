# ABOUTME: Пропускает запрос списка через личный ход Hermes и настоящий клиент MCP.
# ABOUTME: Участники вымышлены. Внутренние вызовы Control идут через канал стенда.
"""Вызывать из recovery.mjs с изолированным реестром и каналом JSON-RPC."""
import asyncio
import json
from unittest.mock import patch

from services.hermes.identity import tool_client
from services.hermes.identity.broker import Broker, LoginDeliveryState
from services.hermes.identity.memory_registry import parse_registry


class Control:
    """Связать брокер с запущенным стендом без системного сокета и ключей."""

    async def call(self, method, params, *, timeout=None):
        """Передать запрос штатному обработчику Control и проверить ответ."""
        print(json.dumps(dict(jsonrpc='2.0', id='read', method=method, params=params)), flush=True)
        answer = json.loads(input())
        if 'error' in answer:
            raise ConnectionError(method)
        return answer['result']


def read_list():
    """Проверить запрет в группе и вернуть видимый результат личного запроса."""
    registry = parse_registry(input())
    uid, = registry
    sender = registry[uid]['telegramId']
    ingress = 995
    broker = Broker({'registryPath': '/unused', 'ingressUid': ingress, 'stagingRoot': '/tmp/staging'}, Control())
    broker.profiles = lambda: registry
    broker.login_state = LoginDeliveryState(':memory:')
    try:
        with asyncio.Runner() as runner:
            def client(method, params, **options):
                return runner.run(broker.call(uid, method, params))

            def applications():
                with patch.object(tool_client, 'broker_call', client):
                    return tool_client.handle('tools/call', {'name': 'brai_telegram_access',
                                                            'arguments': {'action': 'applications'}})

            for private in (False, True):
                turn = 'private' if private else 'group'
                runner.run(broker.call(ingress, 'ingress.admit', {
                    'turnId': turn, 'telegramId': sender, 'privateChat': private,
                    'chatId': sender if private else '-200',
                }))
                try:
                    if private:
                        return applications()
                    try:
                        applications()
                    except PermissionError:
                        pass
                    else:
                        raise AssertionError('В группе раскрыты заявки')
                finally:
                    runner.run(broker.call(ingress, 'ingress.close', {'turnId': turn, 'uid': uid}))
    finally:
        broker.login_state.close()


if __name__ == '__main__':
    print(json.dumps({'answer': read_list()}))
