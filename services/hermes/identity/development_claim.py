# ABOUTME: Deliver an authorized assignment to the actual BB thread after it starts.
# ABOUTME: The initializing prompt contains only a claim token. Auth owns the execution decision.
import os
import re
import sys

from .tool_client import broker_call


MERGE_APPROVAL = (
    'Если для слияния PR требуется согласие Креатора, задай вопрос через встроенную форму BB '
    'AskUserQuestion, чтобы Креатор мог ответить в исходном чате Hermes. Укажи полное имя '
    'репозитория, номер PR, исходную и целевую ветки и полный проверенный SHA головы PR. '
    'Предложи два варианта: «Согласен на слияние» и «Отказываюсь от слияния». '
    'Дождись явного согласия на указанный PR и SHA. Перед слиянием сверь эти данные заново. '
    'Если PR, ветка или SHA изменились, задай вопрос повторно с актуальными данными. '
    'При отказе остановись. Если форма недоступна, дождись явного согласия штатным способом. '
    'Соблюдай действующий порядок слияния и штатные разрешения Codex.'
)


def main():
    thread = os.environ.get('BB_THREAD_ID', '')
    if (len(sys.argv) != 2 or not re.fullmatch(r'[0-9a-f]{64}', sys.argv[1])
            or not re.fullmatch(r'thr_[a-z0-9]+', thread)):
        raise SystemExit('Для получения поручения требуется исходный тред Codex.')
    args = {'claimToken':sys.argv[1], 'threadId':thread}
    path = '/run/brai-hermes-dev-identity/broker.sock'
    try:
        result = broker_call('dev.development-claim', args, path=path)
        if result == {'state':'outcome_unknown'}:
            raise SystemExit('BB не подтвердил запуск этого треда. Остановите выполнение до сверки.')
        task = result['task']
        print(f'{MERGE_APPROVAL}\n\nПоручение Креатора\n{task}', flush=True)
        broker_call('dev.development-delivered', args, path=path)
    except (OSError, ValueError, KeyError):
        raise SystemExit('Не удалось подтвердить выдачу поручения. Остановите выполнение.') from None


if __name__ == '__main__':
    main()
