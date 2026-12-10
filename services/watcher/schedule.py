# ABOUTME: Раскладывает начала проверок по общему окну и вычисляет местное полусуточное окно.
# ABOUTME: Факты активности и время проверки поступают от доверенного исполнителя.
"""Расписание Watcher независимо от времени выполнения модели."""
from datetime import datetime
from zoneinfo import ZoneInfo

WINDOW = 25 * 60
ACTIVE = 3 * 60 * 60


def slot_start(now, rank, total):
    """Начало слота в текущем общем окне, в секундах Unix."""
    if not 0 <= rank < total:
        raise ValueError("invalid watcher slot")
    return int(now // WINDOW) * WINDOW + WINDOW * rank / total


def review_window(now, timezone):
    local = datetime.fromtimestamp(now, ZoneInfo(timezone))
    return f"{local.date().isoformat()}/{local.hour // 12}"


def wake_reasons(now, last_human, next_check, completed_window, timezone, has_items, urgent):
    reasons = []
    if last_human is not None and 0 <= now - last_human < ACTIVE:
        reasons.append("active")
    if next_check is not None and next_check <= now:
        reasons.append("due")
    if urgent:
        reasons.append("change")
    if completed_window != review_window(now, timezone) and has_items:
        reasons.append("review")
    return reasons
