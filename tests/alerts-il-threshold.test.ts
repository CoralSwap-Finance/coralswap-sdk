/**
 * Threshold IL alert semantics (issue: createILAlert impermanent-loss trigger).
 *
 * Pins, through the public API:
 * - `maxILPercent` bounds (0.1-50 inclusive) and rejection outside them
 * - the default 60-second check interval and a custom override
 * - triggering only when the computed IL exceeds the configured percentage,
 *   with `currentILPercent` carried on the alert response
 * - interval throttling of evaluations
 *
 * IL values come from the liquidity module's `calculateIL()`; the expected
 * numbers below are its exact BigInt outputs for ratios 1, 4 and 1.21.
 */
import { AlertModule } from '../src/modules/alerts';
import type { CoralSwapClient } from '../src/client';

const TOKEN_A = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM';
const TOKEN_B = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAFCT4';
const PAIR = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
const OTHER_PAIR = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAFCT4';

function makeClient(reserves: { reserve0: bigint; reserve1: bigint }): {
  client: CoralSwapClient;
  setReserves: (next: { reserve0: bigint; reserve1: bigint }) => void;
} {
  let current = reserves;
  const client = {
    pair: jest.fn().mockReturnValue({
      getReserves: jest.fn().mockImplementation(async () => current),
      getTokens: jest.fn().mockResolvedValue({ token0: TOKEN_A, token1: TOKEN_B }),
    }),
  } as unknown as CoralSwapClient;
  return { client, setReserves: (next) => { current = next; } };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('threshold IL alerts', () => {
  it('rejects maxILPercent outside the 0.1-50 range and accepts the boundaries', async () => {
    const { client } = makeClient({ reserve0: 100n, reserve1: 100n });
    const alerts = new AlertModule(client);

    for (const bad of [0.05, 0, 50.5, 100, Number.NaN]) {
      await expect(
        alerts.createILAlert({ pairAddress: PAIR, maxILPercent: bad }),
      ).rejects.toThrow(/il threshold .* is out of range \(0\.1-50\)/);
    }

    await expect(
      alerts.createILAlert({ pairAddress: PAIR, maxILPercent: 5, checkIntervalMs: 0 }),
    ).rejects.toThrow('checkIntervalMs must be a positive number');

    await expect(alerts.createILAlert({ pairAddress: 'not-an-address', maxILPercent: 5 }))
      .rejects.toThrow(/not a valid Stellar address/);

    const lower = await alerts.createILAlert({ pairAddress: PAIR, maxILPercent: 0.1 });
    const upper = await alerts.createILAlert({ pairAddress: PAIR, maxILPercent: 50 });
    expect(typeof lower).toBe('string');
    expect(typeof upper).toBe('string');
  });

  it('defaults the check interval to 60 seconds and honours an override', async () => {
    const { client } = makeClient({ reserve0: 100n, reserve1: 100n });
    const alerts = new AlertModule(client);

    await alerts.createILAlert({ pairAddress: PAIR, maxILPercent: 5 });
    await alerts.createILAlert({ pairAddress: PAIR, maxILPercent: 5, checkIntervalMs: 5_000 });

    const all = await alerts.getILAlerts(PAIR);
    expect(all).toHaveLength(2);
    expect(all.map((a) => a.checkIntervalMs).sort((a, b) => a - b)).toEqual([5_000, 60_000]);
  });

  it('stays active while IL is within tolerance and reports currentILPercent', async () => {
    const { client, setReserves } = makeClient({ reserve0: 100n, reserve1: 100n });
    const alerts = new AlertModule(client);

    const id = await alerts.createILAlert({ pairAddress: PAIR, maxILPercent: 5, checkIntervalMs: 1 });

    // Baseline evaluation captures the reference price; IL is 0.
    expect(await alerts.checkILAlerts()).toEqual([]);

    // A 10% price drift on either side yields ~0.46% IL, below the 5% bar.
    setReserves({ reserve0: 100n, reserve1: 121n });
    await sleep(5);
    expect(await alerts.checkILAlerts()).toEqual([]);

    const [alert] = await alerts.getILAlerts(PAIR);
    expect(alert.id).toBe(id);
    expect(alert.status).toBe('active');
    expect(alert.currentILPercent).toBeCloseTo(0.46, 1);
  });

  it('triggers when IL exceeds maxILPercent and includes the current percentage', async () => {
    const { client, setReserves } = makeClient({ reserve0: 100n, reserve1: 100n });
    const alerts = new AlertModule(client);

    const id = await alerts.createILAlert({ pairAddress: PAIR, maxILPercent: 5, checkIntervalMs: 1 });

    expect(await alerts.checkILAlerts()).toEqual([]);

    // A 4x price ratio yields exactly 20% impermanent loss (1 - 2*2/(1+4)).
    setReserves({ reserve0: 100n, reserve1: 400n });
    await sleep(5);
    expect(await alerts.checkILAlerts()).toEqual([id]);

    const [alert] = await alerts.getILAlerts(PAIR);
    expect(alert.status).toBe('triggered');
    expect(alert.lastTriggeredAt).toBeGreaterThanOrEqual(alert.createdAt);
    expect(alert.currentILPercent).toBeCloseTo(20, 5);
  });

  it('skips evaluation before the check interval elapses', async () => {
    const { client, setReserves } = makeClient({ reserve0: 100n, reserve1: 100n });
    const alerts = new AlertModule(client);

    const throttled = await alerts.createILAlert({ pairAddress: PAIR, maxILPercent: 5 });

    expect(await alerts.checkILAlerts()).toEqual([]);

    setReserves({ reserve0: 100n, reserve1: 400n });
    // Immediately re-checked: the default 60s interval suppresses evaluation.
    expect(await alerts.checkILAlerts()).toEqual([]);

    const [alert] = await alerts.getILAlerts(PAIR);
    expect(alert.status).toBe('active');
    expect(alert.lastCheckedAt).toBeDefined();
  });

  it('returns only the alerts watching the requested pair', async () => {
    const { client } = makeClient({ reserve0: 100n, reserve1: 100n });
    const alerts = new AlertModule(client);

    await alerts.createILAlert({ pairAddress: PAIR, maxILPercent: 5 });
    await alerts.createILAlert({ pairAddress: OTHER_PAIR, maxILPercent: 5 });

    expect(await alerts.getILAlerts(PAIR)).toHaveLength(1);
    expect((await alerts.getILAlerts(OTHER_PAIR)).every((a) => a.pairAddress === OTHER_PAIR)).toBe(true);
  });
});
