// ABOUTME: Выбирает разрешённый путь обновления и личные новости для одной копии.
// ABOUTME: Получает уже проверенный каталог её канала, не обращается к сети и хранилищу.

/** Остановить переход с кодом, который можно передать администратору без входных данных. */
export function requireUpdate(condition, code = 'INVALID_ARGUMENT') {
  if (!condition) throw Object.assign(new Error(code), {code});
}

/** Разобрать полную версию Brai. Хотфикс следует за стабильным выпуском той же базы. */
export function numbers(version) {
  const m = typeof version === 'string' &&
    /^([1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:h([1-9]\d*))?$/.exec(version);
  requireUpdate(m, 'INVALID_VERSION');
  const values = m.slice(1).map(n => Number(n ?? 0));
  requireUpdate(values.every(Number.isSafeInteger), 'INVALID_VERSION');
  return values;
}

/** Сравнить номера продукта. Номер строки журнала и время публикации не задают порядок. */
export function compareBuilds(a, b) {
  const left = numbers(a.version), right = numbers(b.version);
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return left[i] - right[i];
  }
  return 0;
}

/** Проверить сохранение исправлений на каждом шаге, включая переход через большую версию. */
export function permits(source, target) {
  return !target.withdrawn && target.from.includes(source.digest) && compareBuilds(source, target) < 0
    && source.fixes.every(id => target.fixes.includes(id));
}

/** Найти кратчайшие пути по подписанным рёбрам. Удалённая публикация может быть только источником. */
export function plans(current, catalogue, compatible = () => true) {
  const candidates = catalogue.filter(item => !item.withdrawn && compatible(item)).sort(compareBuilds);
  const paths = new Map([[current.digest, []]]);
  const pending = [current];
  for (const source of pending) {
    for (const target of candidates) {
      if (paths.has(target.digest) || !permits(source, target)) continue;
      paths.set(target.digest, [...paths.get(source.digest), target]);
      pending.push(target);
    }
  }
  return candidates.filter(item => paths.get(item.digest)?.length).reverse()
    .map(item => paths.get(item.digest));
}

/** Каждую новую большую версию подтверждает администратор. Нельзя незаметно пересечь две границы. */
export function sameLine(current, path) {
  return path.every(step => numbers(step.version)[0] === numbers(current.version)[0]);
}

/** Выбрать предложение внутри текущей линии и отдельно переход в следующую доступную линию. */
export function offers(current, catalogue, compatible) {
  const options = plans(current, catalogue, compatible);
  const inside = options.find(path => sameLine(current, path));
  const newer = options.filter(path => !sameLine(current, path));
  const firstMajor = newer.length ? numbers(newer.at(-1).at(-1).version)[0] : null;
  const upgrade = newer.find(path => numbers(path.at(-1).version)[0] === firstMajor);
  return {inside, upgrade};
}

/** Сравнить конечный состав с исходным. Одна карточка имеет один ID во всех переносах. */
export function news(before, after, principal) {
  if (!principal?.active || !['creator', 'admin', 'user', 'guest'].includes(principal.role)) return [];
  const known = new Set(before.changes.map(item => item.id));
  return after.changes.filter(change => !known.has(change.id) && change.summary &&
      change.roles.includes(principal.role) &&
      (!change.capability || principal.capabilities?.includes(change.capability)))
    .map(({id, summary}) => ({id, summary}));
}

/** Действующее право на изменение установки выдают только создателю и администратору. */
export function manager(principal) {
  return Boolean(principal?.active && ['creator', 'admin'].includes(principal.role)
    && principal.id && principal.profileId && Number.isSafeInteger(principal.generation));
}

/** Окно задаётся в UTC, границы в минутах от полуночи. Поддерживается переход через полночь. */
export function inWindow(window, now) {
  if (!window) return true;
  requireUpdate(Array.isArray(window) && window.length === 2 && window[0] !== window[1]
    && window.every(x => Number.isInteger(x) && x >= 0 && x < 1440), 'INVALID_WINDOW');
  const minute = now.getUTCHours() * 60 + now.getUTCMinutes();
  const [start, end] = window;
  return start < end ? minute >= start && minute < end : minute >= start || minute < end;
}

/** Перепроверить политику и поколение права перед автоматическим запуском. */
export function autoAllowed(current, path, policy, principal, now) {
  return Boolean(policy.enabled && !policy.paused && path?.length && sameLine(current, path)
    && manager(principal) && principal.id === policy.owner && principal.generation === policy.generation
    && principal.profileId === policy.profileId && inWindow(policy.window, now)
    && path.every(step => step.digest !== policy.deferred));
}
