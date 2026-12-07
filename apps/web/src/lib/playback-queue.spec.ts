import { describe, expect, it, vi } from 'vitest';
import { queuePlayback } from './playback-queue';

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('playback-queue', () => {
  it('immediately rejects with AbortError when signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const work = vi.fn(async () => 'never');

    await expect(queuePlayback(work, controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(work).not.toHaveBeenCalled();
  });

  it('caps parallel jobs at 2, drains in FIFO order, and frees slots on rejection', async () => {
    const d1 = deferred<string>();
    const d2 = deferred<string>();
    const d4 = deferred<string>();
    const started: number[] = [];

    const c1 = new AbortController();
    const c2 = new AbortController();
    const c3 = new AbortController();
    const c4 = new AbortController();

    const p1 = queuePlayback(() => {
      started.push(1);
      return d1.promise;
    }, c1.signal);
    const p2 = queuePlayback(() => {
      started.push(2);
      return d2.promise;
    }, c2.signal);
    const p3 = queuePlayback(() => {
      started.push(3);
      return Promise.resolve('3');
    }, c3.signal);
    const p4 = queuePlayback(() => {
      started.push(4);
      return d4.promise;
    }, c4.signal);

    // work callbacks execute via Promise.resolve().then(work)
    await Promise.resolve();
    expect(started).toEqual([1, 2]);

    // Abort queued job #3 while still waiting in queue
    c3.abort();
    await expect(p3).rejects.toMatchObject({ name: 'AbortError' });
    expect(started).toEqual([1, 2]);

    // Job 1 fails; job 4 should immediately start after slot frees in finally()
    d1.reject(new Error('network fail'));
    await expect(p1).rejects.toThrow('network fail');
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(started).toEqual([1, 2, 4]);

    d2.resolve('ok-2');
    d4.resolve('ok-4');
    await expect(p2).resolves.toBe('ok-2');
    await expect(p4).resolves.toBe('ok-4');
  });

  it('skips queued jobs aborted cleanly before draining next item', async () => {
    const d1 = deferred<string>();
    const d2 = deferred<string>();
    const d4 = deferred<string>();
    const c1 = new AbortController();
    const c2 = new AbortController();
    const c3 = new AbortController();
    const c4 = new AbortController();

    const p1 = queuePlayback(() => d1.promise, c1.signal);
    const p2 = queuePlayback(() => d2.promise, c2.signal);
    const queuedWork = vi.fn(async () => 'x');
    const p3 = queuePlayback(queuedWork, c3.signal);
    const p4 = queuePlayback(() => d4.promise, c4.signal);

    c3.abort();
    await expect(p3).rejects.toMatchObject({ name: 'AbortError' });
    expect(queuedWork).not.toHaveBeenCalled();

    d1.resolve('1');
    d2.resolve('2');
    d4.resolve('4');
    await expect(Promise.all([p1, p2, p4])).resolves.toEqual(['1', '2', '4']);
  });
});
