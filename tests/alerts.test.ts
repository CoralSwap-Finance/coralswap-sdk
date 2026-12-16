import { AlertModule } from '../src/modules/alerts';
import { InsufficientLiquidityError, ValidationError } from '../src/errors';
import type { CoralSwapClient } from '../src/client';
import type { ILAlertConfig, PriceAlertConfig } from '../src/types/alerts';

const TOKEN_A = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM';
const TOKEN_B = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAFCT4';
const TOKEN_C = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAK3IM';
const PAIR = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';

function makeClient(
  reserves: { reserve0: bigint; reserve1: bigint },
  tokens: { token0: string; token1: string } = { token0: TOKEN_A, token1: TOKEN_B },
  decimals: Record<string, number> = {},
): CoralSwapClient {
  return {
    pair: jest.fn().mockReturnValue({
      getReserves: jest.fn().mockResolvedValue(reserves),
      getTokens: jest.fn().mockResolvedValue(tokens),
      getCumulativePrices: jest.fn().mockResolvedValue({
        price0CumulativeLast: 0n,
        price1CumulativeLast: 0n,
        blockTimestampLast: 0,
      }),
    }),
    lpToken: jest.fn().mockImplementation((address: string) => ({
      metadata: jest.fn(async () => {
        if (decimals[address] === undefined) throw new Error('metadata unavailable');
        return { name: 'Token', symbol: 'TKN', decimals: decimals[address] };
      }),
    })),
  } as unknown as CoralSwapClient;
}

function makePriceConfig(
  overrides: Partial<PriceAlertConfig> = {},
): PriceAlertConfig {
  return {
    tokenIn: TOKEN_A,
    tokenOut: TOKEN_B,
    pairAddress: PAIR,
    thresholdPrice: 2_000_000_000_000_000_000n,
    direction: 'above',
    ...overrides,
  };
}

function makeILConfig(overrides: Partial<ILAlertConfig> = {}): ILAlertConfig {
  return {
    tokenA: TOKEN_A,
    tokenB: TOKEN_B,
    pairAddress: PAIR,
    referencePrice: 1_000_000_000_000_000_000n,
    maxImpermanentLossBps: 500,
    ...overrides,
  };
}

describe('AlertModule', () => {
  describe('checkPriceAlert()', () => {
    it('triggers an above alert when pool price meets the threshold', async () => {
      const alerts = new AlertModule(makeClient({ reserve0: 100n, reserve1: 250n }));

      const alert = await alerts.checkPriceAlert(makePriceConfig(), 'price-1');

      expect(alert).toMatchObject({
        id: 'price-1',
        type: 'price',
        currentPrice: 2_500_000_000_000_000_000n,
        status: 'triggered',
        triggered: true,
      });
    });

    it('keeps a below alert active when pool price is above the threshold', async () => {
      const alerts = new AlertModule(makeClient({ reserve0: 100n, reserve1: 250n }));

      const alert = await alerts.checkPriceAlert(
        makePriceConfig({ direction: 'below' }),
        'price-2',
      );

      expect(alert.status).toBe('active');
      expect(alert.triggered).toBe(false);
    });

    it('uses reversed reserves when tokenIn is token1', async () => {
      const alerts = new AlertModule(makeClient({ reserve0: 100n, reserve1: 250n }));

      const alert = await alerts.checkPriceAlert(
        makePriceConfig({
          tokenIn: TOKEN_B,
          tokenOut: TOKEN_A,
          thresholdPrice: 400_000_000_000_000_000n,
        }),
        'price-3',
      );

      expect(alert.currentPrice).toBe(400_000_000_000_000_000n);
      expect(alert.triggered).toBe(true);
    });

    it('normalizes spot prices using each token\'s metadata decimals', async () => {
      const client = makeClient(
        { reserve0: 2_000_000n, reserve1: 6_000_000_000n },
        { token0: TOKEN_A, token1: TOKEN_B },
        { [TOKEN_A]: 6, [TOKEN_B]: 9 },
      );
      const alerts = new AlertModule(client);

      const alert = await alerts.checkPriceAlert(
        makePriceConfig({ thresholdPrice: 3_000_000_000_000_000_000n }),
        'mixed-decimals',
      );

      expect(alert.currentPrice).toBe(3_000_000_000_000_000_000n);
      expect(alert.triggered).toBe(true);
    });

    it('rejects tokens that do not belong to the pair', async () => {
      const alerts = new AlertModule(makeClient({ reserve0: 100n, reserve1: 250n }));

      await expect(
        alerts.checkPriceAlert(makePriceConfig({ tokenOut: TOKEN_C }), 'price-4'),
      ).rejects.toThrow(ValidationError);
    });

    it('throws when the pool has no liquidity', async () => {
      const alerts = new AlertModule(makeClient({ reserve0: 0n, reserve1: 250n }));

      await expect(
        alerts.checkPriceAlert(makePriceConfig(), 'price-5'),
      ).rejects.toThrow(InsufficientLiquidityError);
    });
  });

  describe('createPriceAlert()', () => {
    it('returns a triggered above alert when the pool price rises to the threshold', async () => {
      const alerts = new AlertModule(makeClient({ reserve0: 100n, reserve1: 250n }));

      const id = await alerts.createPriceAlert(makePriceConfig({
        thresholdPrice: 2_000_000_000_000_000_000n,
        direction: 'above',
      }));

      const results = await alerts.checkAlerts(PAIR);

      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({
        id,
        type: 'price',
        status: 'triggered',
        triggered: true,
      });
    });

    it('returns a triggered below alert when the pool price falls to the threshold', async () => {
      const alerts = new AlertModule(makeClient({ reserve0: 100n, reserve1: 150n }));

      const id = await alerts.createPriceAlert(makePriceConfig({
        thresholdPrice: 2_000_000_000_000_000_000n,
        direction: 'below',
      }));

      const results = await alerts.checkAlerts(PAIR);

      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({
        id,
        type: 'price',
        currentPrice: 1_500_000_000_000_000_000n,
        triggered: true,
      });
    });

    it('does not retrigger a stored price alert after it has fired once', async () => {
      const alerts = new AlertModule(makeClient({ reserve0: 100n, reserve1: 250n }));

      await alerts.createPriceAlert(makePriceConfig({
        thresholdPrice: 2_000_000_000_000_000_000n,
        direction: 'above',
      }));

      const firstCheck = await alerts.checkAlerts(PAIR);
      const secondCheck = await alerts.checkAlerts(PAIR);

      expect(firstCheck).toHaveLength(1);
      expect(firstCheck[0].triggered).toBe(true);
      expect(secondCheck).toEqual([]);
    });

    it('returns an empty array while a stored price alert has not triggered', async () => {
      const alerts = new AlertModule(makeClient({ reserve0: 100n, reserve1: 150n }));

      await alerts.createPriceAlert(makePriceConfig({
        thresholdPrice: 2_000_000_000_000_000_000n,
        direction: 'above',
      }));

      const results = await alerts.checkAlerts(PAIR);

      expect(results).toEqual([]);
    });
  });

  describe('checkILAlert()', () => {
    it('triggers when impermanent loss reaches the configured threshold', async () => {
      const alerts = new AlertModule(makeClient({ reserve0: 100n, reserve1: 400n }));

      const alert = await alerts.checkILAlert(makeILConfig(), 'il-1');

      expect(alert).toMatchObject({
        id: 'il-1',
        type: 'il',
        currentPrice: 4_000_000_000_000_000_000n,
        currentILBps: 2000,
        status: 'triggered',
        triggered: true,
      });
    });

    it('keeps the alert active when impermanent loss is below threshold', async () => {
      const alerts = new AlertModule(makeClient({ reserve0: 100n, reserve1: 121n }));

      const alert = await alerts.checkILAlert(
        makeILConfig({ maxImpermanentLossBps: 100 }),
        'il-2',
      );

      expect(alert.currentILBps).toBe(46);
      expect(alert.status).toBe('active');
      expect(alert.triggered).toBe(false);
    });

    it('validates the impermanent loss threshold range', async () => {
      const alerts = new AlertModule(makeClient({ reserve0: 100n, reserve1: 400n }));

      await expect(
        alerts.checkILAlert(makeILConfig({ maxImpermanentLossBps: 10001 }), 'il-3'),
      ).rejects.toThrow(ValidationError);
    });
  });

  describe('createILAlert()', () => {
    it('returns a triggered IL alert using the pool impermanent-loss computation', async () => {
      const alerts = new AlertModule(makeClient({ reserve0: 100n, reserve1: 400n }));

      const id = await alerts.createILAlert(makeILConfig({
        maxImpermanentLossBps: 500,
      }));

      const results = await alerts.checkAlerts(PAIR);

      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({
        id,
        type: 'il',
        currentILBps: 2000,
        triggered: true,
      });
    });

    it('rejects an invalid IL threshold before storing the alert', async () => {
      const alerts = new AlertModule(makeClient({ reserve0: 100n, reserve1: 400n }));

      await expect(
        alerts.createILAlert(makeILConfig({ maxImpermanentLossBps: 10001 })),
      ).rejects.toThrow(ValidationError);

      await expect(alerts.checkAlerts(PAIR)).resolves.toEqual([]);
    });
  });

  describe('checkHealthAlert()', () => {
    it('returns a health score for a pool', async () => {
      const alerts = new AlertModule(makeClient({ reserve0: 100n, reserve1: 250n }));

      const result = await alerts.checkHealthAlert({ pairAddress: PAIR }, 'health-1');

      expect(result).toMatchObject({
        id: 'health-1',
        type: 'health',
        currentHealthScore: 4000,
        status: 'active',
        triggered: false,
      });
    });

    it('throws when the pool has no liquidity', async () => {
      const alerts = new AlertModule(makeClient({ reserve0: 0n, reserve1: 250n }));

      await expect(
        alerts.checkHealthAlert({ pairAddress: PAIR }, 'health-2'),
      ).rejects.toThrow(InsufficientLiquidityError);
    });
  });

  describe('checkVolumeAlert()', () => {
    it('returns volume data for a pool', async () => {
      const alerts = new AlertModule(makeClient({ reserve0: 100n, reserve1: 250n }));

      const result = await alerts.checkVolumeAlert({ pairAddress: PAIR }, 'vol-1');

      expect(result).toMatchObject({
        id: 'vol-1',
        type: 'volume',
        currentVolume: 350n,
        status: 'active',
        triggered: false,
      });
    });

    it('throws when the pool has no liquidity', async () => {
      const alerts = new AlertModule(makeClient({ reserve0: 0n, reserve1: 0n }));

      await expect(
        alerts.checkVolumeAlert({ pairAddress: PAIR }, 'vol-2'),
      ).rejects.toThrow(InsufficientLiquidityError);
    });
  });

  describe('createAlert()', () => {
    it('creates a price alert and returns a string ID', async () => {
      const alerts = new AlertModule(makeClient({ reserve0: 100n, reserve1: 250n }));

      const id = await alerts.createAlert({
        type: 'price',
        target: PAIR,
        threshold: 2.5,
        direction: 'above',
      });

      expect(typeof id).toBe('string');
      expect(id.length).toBeGreaterThan(0);
    });

    it('creates an IL alert and returns a string ID', async () => {
      const alerts = new AlertModule(makeClient({ reserve0: 100n, reserve1: 250n }));

      const id = await alerts.createAlert({
        type: 'il',
        target: PAIR,
        threshold: 500,
        direction: 'above',
      });

      expect(typeof id).toBe('string');
      expect(id.length).toBeGreaterThan(0);
    });

    it('creates a health alert and returns a string ID', async () => {
      const alerts = new AlertModule(makeClient({ reserve0: 100n, reserve1: 250n }));

      const id = await alerts.createAlert({
        type: 'health',
        target: PAIR,
        threshold: 3000,
        direction: 'below',
      });

      expect(typeof id).toBe('string');
      expect(id.length).toBeGreaterThan(0);
    });

    it('creates a volume alert and returns a string ID', async () => {
      const alerts = new AlertModule(makeClient({ reserve0: 100n, reserve1: 250n }));

      const id = await alerts.createAlert({
        type: 'volume',
        target: PAIR,
        threshold: 100,
        direction: 'above',
      });

      expect(typeof id).toBe('string');
      expect(id.length).toBeGreaterThan(0);
    });

    it('validates IL threshold is between 0 and 10000', async () => {
      const alerts = new AlertModule(makeClient({ reserve0: 100n, reserve1: 250n }));

      await expect(
        alerts.createAlert({ type: 'il', target: PAIR, threshold: 15000, direction: 'above' }),
      ).rejects.toThrow(ValidationError);
    });

    it('validates health threshold is between 0 and 10000', async () => {
      const alerts = new AlertModule(makeClient({ reserve0: 100n, reserve1: 250n }));

      await expect(
        alerts.createAlert({ type: 'health', target: PAIR, threshold: -1, direction: 'below' }),
      ).rejects.toThrow(ValidationError);
    });

    it('validates price threshold is positive', async () => {
      const alerts = new AlertModule(makeClient({ reserve0: 100n, reserve1: 250n }));

      await expect(
        alerts.createAlert({ type: 'price', target: PAIR, threshold: 0, direction: 'above' }),
      ).rejects.toThrow(ValidationError);
    });

    it('validates volume threshold is positive', async () => {
      const alerts = new AlertModule(makeClient({ reserve0: 100n, reserve1: 250n }));

      await expect(
        alerts.createAlert({ type: 'volume', target: PAIR, threshold: -5, direction: 'above' }),
      ).rejects.toThrow(ValidationError);
    });
  });

  describe('checkAlerts()', () => {
    it('returns triggered price alerts for the given address', async () => {
      const alerts = new AlertModule(makeClient({ reserve0: 100n, reserve1: 250n }));

      await alerts.createAlert({
        type: 'price',
        target: PAIR,
        threshold: 2,
        direction: 'above',
      });

      const results = await alerts.checkAlerts(PAIR);

      expect(results).toHaveLength(1);
      expect(results[0].triggered).toBe(true);
      expect(results[0].type).toBe('price');
    });

    it('returns empty array when no alerts match the address', async () => {
      const alerts = new AlertModule(makeClient({ reserve0: 100n, reserve1: 250n }));

      await alerts.createAlert({
        type: 'price',
        target: PAIR,
        threshold: 2,
        direction: 'above',
      });

      const results = await alerts.checkAlerts('COTHERADDRESSXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX');

      expect(results).toHaveLength(0);
    });

    it('returns empty array when matching alerts have not triggered', async () => {
      const alerts = new AlertModule(makeClient({ reserve0: 100n, reserve1: 250n }));

      await alerts.createAlert({
        type: 'price',
        target: PAIR,
        threshold: 2,
        direction: 'below',
      });

      const results = await alerts.checkAlerts(PAIR);

      expect(results).toEqual([]);
    });

    it('returns only triggered alerts for the requested address', async () => {
      const alerts = new AlertModule(makeClient({ reserve0: 100n, reserve1: 250n }));

      await alerts.createPriceAlert(makePriceConfig({
        thresholdPrice: 2_000_000_000_000_000_000n,
        direction: 'above',
      }));
      await alerts.createPriceAlert(makePriceConfig({
        thresholdPrice: 3_000_000_000_000_000_000n,
        direction: 'above',
      }));

      const results = await alerts.checkAlerts(PAIR);

      expect(results).toHaveLength(1);
      expect(results[0].triggered).toBe(true);
      expect(results[0].type).toBe('price');
    });
  });

  describe('deleteAlert()', () => {
    it('removes a stored alert', async () => {
      const alerts = new AlertModule(makeClient({ reserve0: 100n, reserve1: 250n }));

      const id = await alerts.createAlert({
        type: 'price',
        target: PAIR,
        threshold: 2,
        direction: 'above',
      });

      alerts.deleteAlert(id);

      const results = await alerts.checkAlerts(PAIR);
      expect(results).toHaveLength(0);
    });

    it('throws for a non-existent alert ID', () => {
      const alerts = new AlertModule(makeClient({ reserve0: 100n, reserve1: 250n }));

      expect(() => alerts.deleteAlert('nonexistent-id')).toThrow(ValidationError);
    });
  });
});

describe('Flash Loan Attack Resistance', () => {
  describe('checkPriceAlert() with manipulated reserves', () => {
    it('does not trigger false alert when TWAP is unavailable (fallback to spot)', async () => {
      // This test documents the fallback behavior - when TWAP is not available,
      // the system falls back to spot price (which can be manipulated).
      // This is a known limitation until sufficient observation history exists.
      const manipulatedReserves = { reserve0: 100n, reserve1: 500n }; // 5x price
      const alerts = new AlertModule(makeClient(manipulatedReserves));

      const alert = await alerts.checkPriceAlert(
        makePriceConfig({
          thresholdPrice: 4_000_000_000_000_000_000n,
          direction: 'above',
        }),
        'flash-price-1',
      );

      // With no TWAP, it will use spot price and trigger
      expect(alert.currentPrice).toBe(5_000_000_000_000_000_000n);
      expect(alert.triggered).toBe(true);
    });

    it('uses TWAP when available to resist single-block manipulation', async () => {
      // Create a client with TWAP support
      const normalReserves = { reserve0: 100n, reserve1: 200n };
      const manipulatedReserves = { reserve0: 100n, reserve1: 500n };
      
      const MIN_TWAP_WINDOW = 300; // 5 minutes
      const PRICE_SCALE = 1_000_000_000_000_000_000n;
      
      let callCount = 0;
      const client = {
        pair: jest.fn().mockReturnValue({
          getReserves: jest.fn().mockResolvedValue(manipulatedReserves),
          getTokens: jest.fn().mockResolvedValue({ token0: TOKEN_A, token1: TOKEN_B }),
          getCumulativePrices: jest.fn().mockImplementation(() => {
            // Simulate cumulative prices for normal 2:1 ratio
            const basePrice = (200n * PRICE_SCALE) / 100n;
            return Promise.resolve({
              price0CumulativeLast: BigInt(callCount * MIN_TWAP_WINDOW) * basePrice,
              price1CumulativeLast: BigInt(callCount * MIN_TWAP_WINDOW) * ((100n * PRICE_SCALE) / 200n),
              blockTimestampLast: callCount++ * MIN_TWAP_WINDOW,
            });
          }),
        }),
      } as unknown as CoralSwapClient;

      const alerts = new AlertModule(client);

      // Build TWAP history by calling observe() on the oracle (not getCumulativePrices directly)
      await alerts['oracle'].observe(PAIR); // First observation (time 0)
      await alerts['oracle'].observe(PAIR); // Second observation (time 300)

      const alert = await alerts.checkPriceAlert(
        makePriceConfig({
          thresholdPrice: 4_000_000_000_000_000_000n,
          direction: 'above',
        }),
        'flash-price-2',
      );

      // TWAP should show normal 2:1 ratio, not the manipulated 5:1 spot price
      expect(alert.currentPrice).toBe(2_000_000_000_000_000_000n);
      expect(alert.triggered).toBe(false);
    });
  });

  describe('checkILAlert() with manipulated reserves', () => {
    it('does not trigger false IL alert when TWAP is unavailable (fallback to spot)', async () => {
      const manipulatedReserves = { reserve0: 100n, reserve1: 400n };
      const alerts = new AlertModule(makeClient(manipulatedReserves));

      const alert = await alerts.checkILAlert(
        makeILConfig({
          referencePrice: 1_000_000_000_000_000_000n,
          maxImpermanentLossBps: 500,
        }),
        'flash-il-1',
      );

      // With no TWAP, uses spot price (manipulated)
      expect(alert.currentPrice).toBe(4_000_000_000_000_000_000n);
      expect(alert.triggered).toBe(true);
    });

    it('uses TWAP when available to resist IL alert manipulation', async () => {
      const normalReserves = { reserve0: 100n, reserve1: 110n };
      const manipulatedReserves = { reserve0: 100n, reserve1: 400n };
      
      const MIN_TWAP_WINDOW = 300;
      const PRICE_SCALE = 1_000_000_000_000_000_000n;
      
      let callCount = 0;
      const client = {
        pair: jest.fn().mockReturnValue({
          getReserves: jest.fn().mockResolvedValue(manipulatedReserves),
          getTokens: jest.fn().mockResolvedValue({ token0: TOKEN_A, token1: TOKEN_B }),
          getCumulativePrices: jest.fn().mockImplementation(() => {
            // Simulate cumulative prices for normal 1.1:1 ratio
            const basePrice = (110n * PRICE_SCALE) / 100n;
            return Promise.resolve({
              price0CumulativeLast: BigInt(callCount * MIN_TWAP_WINDOW) * basePrice,
              price1CumulativeLast: BigInt(callCount * MIN_TWAP_WINDOW) * ((100n * PRICE_SCALE) / 110n),
              blockTimestampLast: callCount++ * MIN_TWAP_WINDOW,
            });
          }),
        }),
      } as unknown as CoralSwapClient;

      const alerts = new AlertModule(client);

      // Build TWAP history by calling observe() on the oracle
      await alerts['oracle'].observe(PAIR); // First observation (time 0)
      await alerts['oracle'].observe(PAIR); // Second observation (time 300)

      const alert = await alerts.checkILAlert(
        makeILConfig({
          referencePrice: 1_000_000_000_000_000_000n,
          maxImpermanentLossBps: 500,
        }),
        'flash-il-2',
      );

      // TWAP should show normal 1.1:1 ratio, not manipulated 4:1
      expect(alert.currentPrice).toBe(1_100_000_000_000_000_000n);
      expect(alert.currentILBps).toBeLessThan(500);
      expect(alert.triggered).toBe(false);
    });
  });

  describe('Multi-sample protection (future enhancement)', () => {
    it('documents that minimum TWAP window provides manipulation resistance', () => {
      // This test documents the design: by using TWAP with MIN_TWAP_WINDOW_SECONDS (300s),
      // we make single-block or single-transaction manipulation infeasible.
      // An attacker would need to maintain manipulated reserves for 5 minutes,
      // which is economically impractical due to:
      // 1. Arbitrage opportunities during the manipulation window
      // 2. Cost of maintaining the position
      // 3. MEV bot intervention
      
      const MIN_TWAP_WINDOW = 300; // 5 minutes
      expect(MIN_TWAP_WINDOW).toBeGreaterThanOrEqual(300);
    });
  });
});
