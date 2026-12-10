# ABOUTME: Исполняет постоянные задания Auth внутри существующего root broker.
# ABOUTME: Продлевает lease; при потере полномочий завершает собственный Ansible.
"""Последовательная подготовка и остановка личного Hermes без новой службы."""
import asyncio
import contextlib
import json
import logging
import os
from pathlib import Path
import signal
import uuid

logger = logging.getLogger(__name__)


class LifecycleLeaseLost(PermissionError):
    """Auth отозвал право продолжать эту операцию подготовки."""


class LifecycleLeaseUnknown(RuntimeError):
    """Auth не подтвердил аренду из-за неопределённого исхода запроса."""


async def terminate(child):
    """Дать entrypoint закрыть Ansible-группу; затем завершить свой процесс."""
    if child.returncode is not None:
        return
    with contextlib.suppress(ProcessLookupError):
        child.send_signal(signal.SIGTERM)
    try:
        await asyncio.wait_for(child.wait(), 12)
    except asyncio.TimeoutError:
        with contextlib.suppress(ProcessLookupError):
            os.killpg(child.pid, signal.SIGKILL)
        await child.wait()


LIFECYCLE_POLL_SECONDS = 2


class LifecycleRunner:
    """Получать только доверенные Auth-задания, не параметры личного worker."""

    def __init__(self, control, command, *, interval=LIFECYCLE_POLL_SECONDS, renew_interval=10, project_wake=None):
        if (not isinstance(command, list) or not command
                or not all(isinstance(value, str) and value for value in command)
                or not Path(command[0]).is_absolute()):
            raise ValueError('Invalid lifecycle command')
        self.project_wake = project_wake
        self.control, self.command = control, command
        self.interval, self.renew_interval = interval, renew_interval
        self.worker_id = 'broker-' + uuid.uuid4().hex

    async def check_lease(self, operation):
        """Отличить явный отзыв аренды от отказа транспорта или неожиданного ответа."""
        try:
            reply = await self.control.call('identity.lifecycle-renew', {
                'operationId': operation['id'], 'leaseToken': operation['leaseToken']}, timeout=12)
        except Exception as error:
            raise LifecycleLeaseUnknown('Lifecycle lease outcome unknown') from error
        accepted = reply.get('accepted') if isinstance(reply, dict) else None
        if accepted is False:
            raise LifecycleLeaseLost('Lifecycle lease lost')
        if accepted is not True:
            raise LifecycleLeaseUnknown('Lifecycle lease outcome unknown')

    async def renew(self, operation):
        """Прерывать собственную работу, когда Auth перестал подтверждать аренду."""
        while True:
            await asyncio.sleep(self.renew_interval)
            await self.check_lease(operation)

    async def execute(self, operation):
        """Ограничить длительность и передать user только через stdin root entrypoint."""
        if operation.get('kind') not in ('prepare', 'stop') or not isinstance(operation.get('user'), dict):
            raise ValueError('Invalid lifecycle operation')
        payload = json.dumps({'user': {**operation['user'], 'preparingGeneration': operation['generation']}}).encode()
        child = await asyncio.create_subprocess_exec(*self.command, '--action', operation['kind'],
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL, start_new_session=True,
            env={'PATH': '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'})
        renewal = asyncio.create_task(self.renew(operation))
        work = asyncio.create_task(child.communicate(payload))
        try:
            done, _ = await asyncio.wait({work, renewal}, timeout=630,
                                        return_when=asyncio.FIRST_COMPLETED)
            if renewal in done:
                await renewal
                raise LifecycleLeaseLost('Lifecycle lease lost')
            if work not in done:
                raise TimeoutError('Lifecycle timeout')
            output, _ = await work
            if child.returncode != 0:
                return False
            if len(output) > 4096:
                raise ValueError('Invalid lifecycle receipt')
            receipt = json.loads(output)
            if receipt != {'rolePolicyVersion': 1, 'role': operation['user']['role']}:
                raise ValueError('Unconfirmed runtime policy')
            # AIDEV-NOTE: Повторная проверка закрывает окно между health и завершением.
            await self.check_lease(operation)
            return True
        finally:
            renewal.cancel()
            await asyncio.gather(renewal, return_exceptions=True)
            await terminate(child)
            await asyncio.gather(work, return_exceptions=True)

    async def once(self):
        """Захватить одно задание; неизвестный результат завершения сверяется через Auth."""
        response = await self.control.call('identity.lifecycle-claim', {'workerId': self.worker_id, 'rolePolicyVersion': 1}, timeout=12)
        operation = response.get('operation')
        if operation is None:
            return False
        if self.project_wake is not None:
            self.project_wake.set()
        try:
            success = await self.execute(operation)
            error_code = None if success else 'PROFILE_FAILED'
        except asyncio.CancelledError:
            raise
        except LifecycleLeaseUnknown:
            # Дочерний процесс остановлен. Auth сам выдаст новую аренду после истечения прежней.
            logger.warning('Profile lifecycle lease unconfirmed: operation=%s', operation['id'])
            return False
        except LifecycleLeaseLost:
            # Отменённая операция освобождает собственный lease после остановки child.
            await self.control.call('identity.lifecycle-complete', {
                'operationId': operation['id'], 'leaseToken': operation['leaseToken'],
                'success': False, 'errorCode': 'PROFILE_LEASE_LOST'}, timeout=12)
            return True
        except TimeoutError:
            success, error_code = False, 'PROFILE_TIMEOUT'
        except ValueError:
            success, error_code = False, 'PROFILE_RECEIPT_INVALID'
        except OSError:
            success, error_code = False, 'PROFILE_START_FAILED'
        except Exception:
            success, error_code = False, 'PROFILE_FAILED'
        if not success:
            # AIDEV-NOTE: Сообщение исключения и stdout могут содержать секреты.
            logger.error('Profile lifecycle failed: operation=%s code=%s', operation['id'], error_code)
        await self.control.call('identity.lifecycle-complete', {
            'operationId': operation['id'], 'leaseToken': operation['leaseToken'],
            'success': success, **({'errorCode': error_code} if error_code else {})}, timeout=12)
        if self.project_wake is not None:
            self.project_wake.set()
        return True

    async def reconcile_storage(self, pending_dir, command):
        """Применить подтверждённые Auth повышения после завершения операции или перезапуска."""
        directory = Path(pending_dir)
        if not directory.is_absolute() or not isinstance(command, list) or not command or not Path(command[0]).is_absolute():
            raise ValueError('Invalid storage reconciliation configuration')
        while True:
            child = None
            try:
                if directory.is_dir() and any(directory.iterdir()):
                    child = await asyncio.create_subprocess_exec(*command, stdin=asyncio.subprocess.DEVNULL,
                        stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL, start_new_session=True,
                        env={'PATH': '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'})
                    if await child.wait() != 0:
                        logger.warning('Storage role reconciliation remains pending')
            except OSError:
                logger.warning('Storage role reconciliation temporarily unavailable')
            finally:
                if child is not None:
                    await terminate(child)
            await asyncio.sleep(self.interval)

    async def run(self):
        """Опросить постоянное состояние; сетевой отказ не теряет поручение."""
        while True:
            try:
                processed = await self.once()
            except asyncio.CancelledError:
                raise
            except Exception:
                if self.project_wake is not None:
                    self.project_wake.set()
                processed = False
            await asyncio.sleep(0 if processed else self.interval)
