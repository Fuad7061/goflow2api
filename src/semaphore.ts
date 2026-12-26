/** Simple FIFO semaphore used to cap concurrent upstream generations. */
export class Semaphore {
  private active = 0;
  // Set preserves FIFO order and lets disconnects remove a waiter directly.
  private queue = new Set<() => void>();

  constructor(private limit: number, private maxWaiting = 128) {
    this.limit = Number.isSafeInteger(limit) ? Math.max(1, limit) : 1;
  }

  stats() {
    return { limit: this.limit, active: this.active, waiting: this.queue.size };
  }

  /** Update concurrency limits at runtime without dropping in-flight permits. */
  setLimits(limit: number, maxWaiting?: number) {
    if (Number.isSafeInteger(limit) && limit >= 1) this.limit = limit;
    if (maxWaiting !== undefined && Number.isSafeInteger(maxWaiting) && maxWaiting >= 0) {
      this.maxWaiting = maxWaiting;
    }
    while (this.active < this.limit && this.queue.size > 0) {
      const next = this.queue.values().next().value;
      if (!next) break;
      next();
    }
  }

  async acquire(timeoutMs: number, signal?: AbortSignal): Promise<() => void> {
    signal?.throwIfAborted();
    if (this.active < this.limit) return this.permit();
    if (this.queue.size >= this.maxWaiting) throw new Error("server busy: queue full");
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        this.queue.delete(grant);
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
      };
      const grant = () => {
        cleanup();
        resolve(this.permit());
      };
      const cancel = () => {
        cleanup();
        reject(signal?.reason ?? new Error("server busy: concurrency limit reached"));
      };
      const timer = setTimeout(cancel, timeoutMs);
      this.queue.add(grant);
      signal?.addEventListener("abort", cancel, { once: true });
    });
  }

  private permit() {
    this.active++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active--;
      const next = this.queue.values().next().value;
      next?.();
    };
  }
}
