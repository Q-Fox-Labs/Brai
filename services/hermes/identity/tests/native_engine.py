# ABOUTME: Предоставляет тестам исходники и модули собранного Hermes.
# ABOUTME: Проверяет путь кандидата и не выбирает установленный Hermes вместо него.
from importlib import import_module
import ast
import os
from pathlib import Path
from unittest import SkipTest


def engine_path(relative):
    """Найти файл в изолированном кандидате, предоставленном запуском тестов."""
    candidate = os.environ.get('HERMES_TEST_CANDIDATE')
    if not candidate:
        raise SkipTest('Нужна собранная копия Hermes HERMES_TEST_CANDIDATE')
    path = Path(candidate).resolve() / relative
    if not path.is_file():
        raise AssertionError(f'В кандидате отсутствует {relative}: {path}')
    return path


def native_module(name):
    """Импортировать настоящий модуль и сверить путь с кандидатом."""
    path = engine_path(name.replace('.', '/') + '.py')
    module = import_module(name)
    actual = Path(module.__file__).resolve()
    if actual != path:
        raise AssertionError(f'Модуль {name} загружен из {actual}, ожидается {path}')
    return module


def native_method(relative, name):
    """Найти одноимённый метод в кандидате для проверки с подставными зависимостями."""
    path = engine_path(relative)
    matches = [node for node in ast.walk(ast.parse(path.read_text()))
               if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == name]
    if len(matches) != 1:
        raise AssertionError(f'{relative}: ожидается одно определение {name}, найдено {len(matches)}')
    return matches[0]
