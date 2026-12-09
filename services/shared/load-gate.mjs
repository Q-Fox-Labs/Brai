// ABOUTME: Ограничивает число активных и ожидающих операций History и Alerts.
// ABOUTME: После тайм-аута активный слот освобождается только по завершении работы.
export function createServiceLoadGate(limits, Fault, options = {}) {
  const deadlineMs = options.deadlineMs ?? limits.deadlineMs;
  const activeLimit = options.active ?? limits.active;
  const queueLimit = options.queue ?? limits.queue;
  if (![deadlineMs, activeLimit, queueLimit].every(value => Number.isSafeInteger(value) && value > 0)) {
    throw new Error("INVALID_LOAD_GATE_LIMITS");
  }

  let accepting = true;
  let active = 0;
  const queue = [];
  const idleWaiters = new Set();

  function signalIdle() {
    if (active !== 0 || queue.length !== 0) return;
    for (const resolve of idleWaiters) resolve();
    idleWaiters.clear();
  }

  function startAvailable() {
    while (active < activeLimit && queue.length > 0) {
      const entry = queue.shift();
      entry.start();
    }
    signalIdle();
  }

  function run(work, runOptions = {}) {
    if (!accepting) return Promise.reject(new Fault("BUSY"));
    if (runOptions.deadlineAt !== undefined && !Number.isFinite(runOptions.deadlineAt)) return Promise.reject(new Error("INVALID_LOAD_GATE_DEADLINE"));

    return new Promise((resolve, reject) => {
      const startedAt = performance.now();
      const deadlineAt = Math.min(startedAt + deadlineMs, runOptions.deadlineAt ?? Infinity);
      if (deadlineAt <= startedAt) {
        reject(new Fault("DEADLINE_EXCEEDED"));
        return;
      }
      const controller = new AbortController();
      let started = false;
      let responseSettled = false;
      let released = false;
      let timer;


      const removeQueuedEntry = () => {
        const index = queue.indexOf(entry);
        if (index >= 0) queue.splice(index, 1);
      };
      const settleResponse = (error, value) => {
        if (responseSettled) return;
        responseSettled = true;
        if (error !== undefined) reject(error);
        else resolve(value);
      };
      const release = () => {
        if (released) return;
        released = true;
        clearTimeout(timer);
        runOptions.signal?.removeEventListener("abort", abortForDeadline);
        active--;
        startAvailable();
      };
      const abortForDeadline = () => {
        controller.abort();
        if (!started) {
          removeQueuedEntry();
          clearTimeout(timer);
          runOptions.signal?.removeEventListener("abort", abortForDeadline);
          settleResponse(new Fault("DEADLINE_EXCEEDED"));
          signalIdle();
          return;
        }
        settleResponse(new Fault("DEADLINE_EXCEEDED"));
      };
      const entry = {
        start() {
          if (started || responseSettled) return;
          started = true;
          active++;
          void Promise.resolve().then(() => {
            if (controller.signal.aborted || performance.now() >= deadlineAt) throw new Fault("DEADLINE_EXCEEDED");
            return work({
              deadlineAt,
              signal: controller.signal,
              ...(runOptions.responseBudgetBytes === undefined ? {} : { responseBudgetBytes: runOptions.responseBudgetBytes }),
            });
          }).then(
            value => settleResponse(undefined, value),
            error => settleResponse(error),
          ).finally(release);
        },
        expire: abortForDeadline,
      };

      if (runOptions.signal?.aborted) {
        settleResponse(new Fault("DEADLINE_EXCEEDED"));
        return;
      }
      runOptions.signal?.addEventListener("abort", abortForDeadline, { once: true });
      timer = setTimeout(entry.expire, Math.max(1, deadlineAt - performance.now()));
      if (active < activeLimit && queue.length === 0) {
        entry.start();
      } else if (queue.length < queueLimit) {
        queue.push(entry);
      } else {
        clearTimeout(timer);
        runOptions.signal?.removeEventListener("abort", abortForDeadline);
        settleResponse(new Fault("BUSY"));
      }
    });
  }

  return {
    run,
    stopAccepting() {
      accepting = false;
    },
    drain() {
      if (active === 0 && queue.length === 0) return Promise.resolve();
      return new Promise(resolve => idleWaiters.add(resolve));
    },
  };
}
