import { afterEach, describe, expect, it, vi } from 'vitest';
import { expectLinearAsync } from './timing.js';

describe('expectLinearAsync', () => {
  afterEach(() => vi.restoreAllMocks());

  /** Runs the check on a fake clock; `cost` gives the time of each run. */
  function check(cost: (n: number, run: number) => number) {
    let now = 0;
    let runs = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    return expectLinearAsync(
      async (n) => {
        now += cost(n, runs++);
      },
      10,
      { attempts: 3 }
    );
  }

  it('fails a quadratic run even when the first small measurements are slow', async () => {
    await expect(check((n, run) => (n * n) / 10 + (run < 4 && n === 10 ? 50 : 0))).rejects.toThrow(
      /4n took/
    );
  });

  it('passes a linear run when one large measurement is slow', async () => {
    await check((n, run) => n + (run < 3 && n === 40 ? 500 : 0));
  });
});
