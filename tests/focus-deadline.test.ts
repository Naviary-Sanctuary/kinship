import { describe, expect, test } from 'bun:test';
import { Kinship } from '../src';
import type { KinshipParrotInput } from '../src';

describe('focused read deadlines', () => {
  test('limits waiting for a root lookup that never settles and aborts the signal given to the source', async () => {
    let adapterSignal: AbortSignal | undefined;
    const result = Kinship.focus(
      {
        getByIds: (_ids, signal) => {
          adapterSignal = signal;
          return new Promise(() => {});
        },
        getChildren: () => {
          throw new Error('No descendants may be read after timeout.');
        },
      },
      { id: 'F', depth: 1, timeoutMs: 20 },
    );
    await expect(result).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(adapterSignal?.aborted).toBe(true);
    await expect(result).rejects.toBe(adapterSignal?.reason);
  });

  test('cancels a pending second generation lookup and consumes a late failure without starting a new read', async () => {
    const caller = new AbortController();
    const reason = { code: 'client-disconnected' };
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let fail!: (error: Error) => void;
    const pending = new Promise<readonly KinshipParrotInput[]>((_, reject) => {
      fail = reject;
    });
    let adapterSignal: AbortSignal | undefined;
    let reads = 0;
    const focus = Kinship.focus(
      {
        getByIds: () => {
          reads++;
          return [{ id: 'F', fatherId: 'parent' }];
        },
        getChildren: (_ids, _limit, signal) => {
          reads++;
          adapterSignal = signal;
          entered();
          return pending;
        },
      },
      { id: 'F', depth: 3, timeoutMs: 60_000, signal: caller.signal },
    );
    await started;
    caller.abort(reason);
    await expect(focus).rejects.toBe(reason);
    expect(adapterSignal?.reason).toBe(reason);
    fail(new Error('Late data source failure'));
    await Bun.sleep(1);
    expect(reads).toBe(2);
  });

  test('uses one deadline for the whole request when a source uses its cancellation signal', async () => {
    const signals: AbortSignal[] = [];
    const focus = Kinship.focus(
      {
        getByIds: (_ids, signal) => {
          signals.push(signal!);
          return [{ id: 'F' }];
        },
        getChildren: (_ids, _limit, signal) => {
          signals.push(signal!);
          return new Promise((_, reject) =>
            signal!.addEventListener('abort', () => reject(new Error('Query cancelled')), { once: true }),
          );
        },
      },
      { id: 'F', depth: 1, timeoutMs: 50 },
    );
    await expect(focus).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(signals).toHaveLength(2);
    expect(signals[0]).toBe(signals[1]);
    expect(signals[1]?.aborted).toBe(true);
  });

  test('detects an over-budget synchronous evaluation before returning a successful graph', async () => {
    const memory = new Int32Array(new SharedArrayBuffer(4));
    let attemptedChildren = false;
    const focus = Kinship.focus(
      {
        getByIds: () => [
          {
            get id() {
              // Block the JS thread so the timer callback cannot signal expiry until after validation.
              Atomics.wait(memory, 0, 0, 60);
              return 'F';
            },
          },
        ],
        getChildren: () => {
          attemptedChildren = true;
          return [];
        },
      },
      { id: 'F', depth: 0, timeoutMs: 20 },
    );
    await expect(focus).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(attemptedChildren).toBe(false);
  });

  test('releases the caller listener on success and leaves no alarm that later aborts completed reads', async () => {
    const listeners = new Set<() => void>();
    const caller = {
      aborted: false,
      throwIfAborted() {},
      addEventListener(_type: string, listener: () => void) {
        listeners.add(listener);
      },
      removeEventListener(_type: string, listener: () => void) {
        listeners.delete(listener);
      },
    } as unknown as AbortSignal;
    let finishedSignal: AbortSignal | undefined;
    const done = await Kinship.focus(
      {
        getByIds: (_ids, signal) => {
          expect(listeners.size).toBe(1);
          finishedSignal = signal;
          return [{ id: 'F' }];
        },
        getChildren: () => [],
      },
      { id: 'F', depth: 0, timeoutMs: 100, signal: caller },
    );
    expect(done.ok).toBe(true);
    expect(listeners.size).toBe(0);
    await Bun.sleep(150);
    expect(finishedSignal?.aborted).toBe(false);
  });

  test('a listener left by an earlier adapter read cannot swallow the engine timeout', async () => {
    let childrenRequested = false;
    const focus = Kinship.focus(
      {
        getByIds: (_ids, signal) => {
          signal!.addEventListener('abort', (event) => event.stopImmediatePropagation());
          return [{ id: 'F' }];
        },
        getChildren: () => {
          childrenRequested = true;
          return new Promise(() => {});
        },
      },
      { id: 'F', depth: 1, timeoutMs: 50 },
    );
    await expect(focus).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(childrenRequested).toBe(true);
  });

  test('rejects invalid budgets and unusable signals before contacting the source', async () => {
    let reads = 0;
    const source = {
      getByIds: () => {
        reads++;
        return [];
      },
      getChildren: () => [],
    };
    const options = { id: 'F', depth: 0 };
    const badOptions = [
      ...[0, -1, 1.5, NaN, Infinity, 60_001].map((timeoutMs) => ({ ...options, timeoutMs })),
      { ...options, signal: { throwIfAborted() {} } as AbortSignal },
    ];
    const results = await Promise.all(badOptions.map((entry) => Kinship.focus(source, entry)));
    expect(results.every((result) => !result.ok && result.issues[0]?.code === 'INVALID_INPUT')).toBe(true);
    expect(reads).toBe(0);
  });
});
