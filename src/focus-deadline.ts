import type { KinshipAbortSignal } from './model.js';

/** One monotonic deadline spans all data-source reads and synchronous projection of a focus request. */
export class FocusDeadline {
  readonly #controller = new AbortController();
  readonly #expiresAt: number;
  readonly #timeoutMs: number;
  readonly #timer: ReturnType<typeof setTimeout>;
  readonly #caller: KinshipAbortSignal | undefined;
  #interruptRead: ((reason: unknown) => void) | undefined;
  readonly #forwardAbort = () => this.interrupt(this.#caller?.reason);
  readonly #expire = () => {
    this.interrupt(new DOMException(`The pedigree read exceeded its ${this.#timeoutMs} ms deadline.`, 'TimeoutError'));
  };

  constructor(timeoutMs: number, caller: KinshipAbortSignal | undefined) {
    this.#timeoutMs = timeoutMs;
    this.#expiresAt = performance.now() + timeoutMs;
    // Native composition also observes aborts when another caller listener stops event propagation.
    // Earlier Node 20 versions and portable signal implementations use the DOM event contract.
    this.#caller =
      caller instanceof AbortSignal && typeof AbortSignal.any === 'function' ? AbortSignal.any([caller]) : caller;
    this.#caller?.addEventListener('abort', this.#forwardAbort, { once: true });
    this.#timer = setTimeout(this.#expire, timeoutMs);
  }

  private interrupt(reason: unknown): void {
    if (this.#controller.signal.aborted) return;
    // Settle the engine independently of handlers installed by the adapter on its native signal.
    this.#interruptRead?.(reason);
    this.#controller.abort(reason);
  }

  check(): void {
    if (this.#caller?.aborted) this.#forwardAbort();
    if (!this.#controller.signal.aborted && performance.now() >= this.#expiresAt) this.#expire();
    this.#controller.signal.throwIfAborted();
  }

  async read<T>(operation: (signal: AbortSignal) => T | Promise<T>): Promise<T> {
    this.check();
    const { signal } = this.#controller;
    // Focus traverses one source batch at a time; only its pending wait can need interruption.
    const interrupted = new Promise<never>((_, reject) => {
      this.#interruptRead = reject;
    });
    try {
      // Adopt throws and late rejections even if the adapter ignores the signal.
      const reading = new Promise<T>((resolve) => resolve(operation(signal)));
      return await Promise.race([reading, interrupted]);
    } finally {
      this.#interruptRead = undefined;
      this.check();
    }
  }

  dispose(): void {
    clearTimeout(this.#timer);
    this.#caller?.removeEventListener('abort', this.#forwardAbort);
  }
}
