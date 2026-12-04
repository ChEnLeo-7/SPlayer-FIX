/** Coalesce account changes without overlapping asynchronous work. */
export const createCoalescedAccountWork = (
  work: () => Promise<void>,
  onError: (error: unknown) => void,
  delayMs = 40,
): { request(): void; flush(): Promise<void>; cancel(): void } => {
  let dirty = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;
  let cancellation = 0;

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const flush = (): Promise<void> => {
    clearTimer();
    if (running) return running;
    if (!dirty) return Promise.resolve();

    // Defer entry so running is assigned even if work throws synchronously or
    // requests another pass before returning its promise.
    running = Promise.resolve().then(async () => {
      try {
        while (dirty) {
          dirty = false;
          const startedAtCancellation = cancellation;
          try {
            await work();
          } catch (error) {
            // Keep failed work retryable, unless cancel explicitly discarded it.
            if (cancellation === startedAtCancellation) dirty = true;
            throw error;
          }
        }
      } finally {
        // No await between the last dirty check and releasing ownership: a
        // request either joins this drain or starts a new timer, never gets lost.
        running = undefined;
      }
    });
    return running;
  };

  return {
    request() {
      dirty = true;
      if (running || timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        void flush().catch(onError);
      }, delayMs);
    },
    flush,
    cancel() {
      clearTimer();
      dirty = false;
      cancellation += 1;
    },
  };
};
