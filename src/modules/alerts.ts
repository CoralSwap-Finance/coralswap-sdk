import { CoralSwapClient } from '@/client';
import { PRECISION } from '@/config';
import {
  ValidationError,
  CoralSwapSDKError,
  InsufficientLiquidityError,
  InvalidThresholdError,
} from '@/errors';
import { OracleModule } from './oracle';
import { LiquidityModule } from './liquidity';
import {
  AlertConfigLegacy,
  AlertStatusLegacy,
  AlertConfig,
  AlertCondition,
  AlertSeverity,
  AlertStatus,
  AlertFrequency,
  AlertInstance,
  AlertSummary,
  AlertConfigV2,
  AlertStatusV2,
  PriceAlertConfig,
  ILAlertConfig,
  HealthAlertConfig,
  VolumeAlertConfig,
  PriceAlert,
  ILAlert,
  HealthAlert,
  VolumeAlert,
  Alert,
  PriceAlertParams,
  ILAlertParams,
  ThresholdPriceAlert,
  ThresholdILAlert,
} from '@/types/alerts';
import {
  validateAddress,
  validateDistinctTokens,
  validatePositiveAmount,
} from '@/utils/validation';

const PRICE_SCALE = 1_000_000_000_000_000_000n;
const PRICE_SCALE_SQRT = 1_000_000_000n;
const USD_SCALE = 100_000_000n;
const BPS = 10_000n;
const DEFAULT_COOLDOWN_SECONDS = 900;
const MAX_ALERTS_PER_USER = 50;
const DEFAULT_FREQUENCY: AlertFrequency = 'interval';
const MIN_IL_PERCENT = 0.1;
const MAX_IL_PERCENT = 50;
const DEFAULT_IL_CHECK_INTERVAL_MS = 60_000;

export type AlertMetric =
  | 'reserve_ratio'
  | 'price_deviation'
  | 'volume_anomaly'
  | 'fee_accumulation'
  | 'lp_supply_change'
  | 'custom';

export type AlertOperator = 'gt' | 'gte' | 'lt' | 'lte' | 'eq' | 'neq';

export interface CreateAlertParams {
  name: string;
  description?: string;
  severity: AlertSeverity;
  condition: AlertCondition;
  threshold: bigint;
  frequency?: AlertFrequency;
  cooldownSeconds?: number;
  monitoredAddresses: string[];
  enabled?: boolean;
}

export interface UpdateAlertParams {
  name?: string;
  description?: string;
  severity?: AlertSeverity;
  condition?: AlertCondition;
  threshold?: bigint;
  frequency?: AlertFrequency;
  cooldownSeconds?: number;
  monitoredAddresses?: string[];
  metadata?: Record<string, string>;
}

export interface AlertEvent {
  alertId: string;
  name: string;
  severity: AlertSeverity;
  condition: AlertCondition;
  actualValue: bigint;
  targetAddress: string;
  ledger: number;
  timestamp: string;
}

interface StoredGenericAlertV2 {
  kind: 'generic';
  id: string;
  config: AlertConfigV2;
  target: string;
  triggeredAt?: number;
  createdAt: number;
}

interface StoredPriceAlertV2 {
  kind: 'price';
  id: string;
  config: PriceAlertConfig;
  target: string;
  triggeredAt?: number;
  createdAt: number;
}

interface StoredILAlertV2 {
  kind: 'il';
  id: string;
  config: ILAlertConfig;
  target: string;
  triggeredAt?: number;
  createdAt: number;
}

type StoredAlertV2 = StoredGenericAlertV2 | StoredPriceAlertV2 | StoredILAlertV2;

export class AlertsModule {
  private readonly client: CoralSwapClient;
  private readonly oracle: OracleModule;
  private readonly rules: Map<string, AlertInstance> = new Map();

  constructor(client: CoralSwapClient) {
    this.client = client;
    this.oracle = new OracleModule(client);
  }

  async createAlert(config: AlertConfigLegacy): Promise<string> {
    if (this.rules.size >= MAX_ALERTS_PER_USER) {
      throw new ValidationError(`Maximum of ${MAX_ALERTS_PER_USER} alert rules reached`);
    }
    for (const addr of config.monitoredAddresses) {
      validateAddress(addr, 'monitoredAddresses');
    }
    if (config.threshold <= 0n) {
      throw new ValidationError('threshold must be a positive integer', { threshold: config.threshold.toString() });
    }
    const id = `alert_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const resolvedConfig: AlertConfigLegacy = {
      ...config,
      frequency: config.frequency ?? DEFAULT_FREQUENCY,
      cooldownSeconds: config.cooldownSeconds ?? DEFAULT_COOLDOWN_SECONDS,
      enabled: config.enabled ?? true,
    };
    this.rules.set(id, { id, config: resolvedConfig, status: 'active', fireCount: 0 });
    return id;
  }

  async updateAlert(alertId: string, updates: Partial<AlertConfigLegacy>): Promise<void> {
    const existing = this.rules.get(alertId);
    if (!existing) throw new ValidationError(`Alert not found: ${alertId}`);
    this.rules.set(alertId, { ...existing, config: { ...existing.config, ...updates }, status: 'active' });
  }

  async acknowledgeAlert(alertId: string): Promise<void> {
    const instance = this.rules.get(alertId);
    if (!instance) throw new ValidationError(`Alert not found: ${alertId}`);
    if (instance.status !== 'fired') throw new ValidationError(`Cannot acknowledge alert in status ${instance.status}`);
    this.rules.set(alertId, { ...instance, status: 'acknowledged' });
  }

  async resolveAlert(alertId: string): Promise<void> {
    const instance = this.rules.get(alertId);
    if (!instance) throw new ValidationError(`Alert not found: ${alertId}`);
    this.rules.set(alertId, { ...instance, status: 'resolved' });
  }

  async archiveAlert(alertId: string): Promise<void> {
    const instance = this.rules.get(alertId);
    if (!instance) throw new ValidationError(`Alert not found: ${alertId}`);
    this.rules.set(alertId, { ...instance, status: 'archived' });
  }

  async setAlertPaused(alertId: string, paused: boolean): Promise<void> {
    const instance = this.rules.get(alertId);
    if (!instance) throw new ValidationError(`Alert not found: ${alertId}`);
    this.rules.set(alertId, { ...instance, status: paused ? 'paused' : 'active' });
  }

  async getAlert(alertId: string): Promise<AlertInstance> {
    const instance = this.rules.get(alertId);
    if (!instance) throw new ValidationError(`Alert not found: ${alertId}`);
    return instance;
  }

  async listAlerts(statusFilter?: AlertStatusLegacy): Promise<AlertInstance[]> {
    const all = Array.from(this.rules.values());
    return statusFilter ? all.filter((a) => a.status === statusFilter) : all;
  }

  async getAlertSummary(): Promise<AlertSummary> {
    const all = Array.from(this.rules.values());
    const bySeverity: Record<AlertSeverity, number> = { info: 0, warning: 0, critical: 0 };
    const byStatus: Record<AlertStatusLegacy, number> = { active: 0, paused: 0, fired: 0, acknowledged: 0, resolved: 0, archived: 0 };
    const now = Math.floor(Date.now() / 1000);
    const twentyFourHoursAgo = now - 86_400;
    let firedLast24h = 0;
    for (const instance of all) {
      bySeverity[instance.config.severity]++;
      byStatus[instance.status]++;
      if (instance.lastFiredAt && instance.lastFiredAt >= twentyFourHoursAgo) firedLast24h++;
    }
    return { total: all.length, bySeverity, byStatus, firedLast24h };
  }

  async evaluateAll(): Promise<string[]> {
    const fired: string[] = [];
    const now = Math.floor(Date.now() / 1000);
    for (const [id, instance] of this.rules) {
      if (instance.status === 'paused' || instance.status === 'archived' || instance.status === 'resolved') continue;
      if (!instance.config.enabled) continue;
      if (instance.config.frequency === 'interval' && instance.lastFiredAt &&
          now - instance.lastFiredAt < (instance.config.cooldownSeconds ?? DEFAULT_COOLDOWN_SECONDS)) continue;
      if (instance.config.frequency === 'once' && instance.fireCount > 0) continue;
      const currentValue = await this.fetchMetric(instance.config.condition, instance.config.monitoredAddresses);
      const triggered = this.evaluateCondition(instance.config.condition, currentValue, instance.config.threshold);
      const updated: AlertInstance = { ...instance, currentValue, lastEvaluatedAt: now };
      if (triggered) {
        updated.status = 'fired';
        updated.lastFiredAt = now;
        updated.fireCount += 1;
        fired.push(id);
      }
      this.rules.set(id, updated);
    }
    return fired;
  }

  cleanupArchived(): void {
    for (const [id, instance] of this.rules) {
      if (instance.status === 'archived') this.rules.delete(id);
    }
  }

  private async fetchMetric(condition: AlertCondition, addresses: string[]): Promise<bigint> {
    switch (condition) {
      case 'price_above': case 'price_below': return this.fetchPrice(addresses[0]);
      case 'volume_above': return this.fetchVolume24h(addresses);
      case 'liquidity_below': return this.fetchLiquidity(addresses);
      case 'gas_above': return this.fetchAverageGas();
      case 'reserve_change': return this.fetchReserveChange(addresses[0]);
      default: return 0n;
    }
  }

  private async fetchPrice(_address: string): Promise<bigint> {
    try {
      // Try to use TWAP (manipulation-resistant) first
      const twap = await this.oracle.getTWAP(_address);
      if (twap) {
        // Use TWAP price0 (token1 per token0)
        return twap.price0TWAP;
      }

      // Fallback to spot price if TWAP not yet available
      const p = this.client.pair(_address);
      const r = await p.getReserves();
      return r.reserve0 === 0n || r.reserve1 === 0n ? 0n : (r.reserve1 * 10_000_000n) / r.reserve0;
    } catch {
      return 0n;
    }
  }

  private async fetchVolume24h(_addresses: string[]): Promise<bigint> { return 0n; }

  private async fetchLiquidity(_addresses: string[]): Promise<bigint> {
    try { let t = 0n; for (const a of _addresses) { const p = this.client.pair(a); const r = await p.getReserves(); t += r.reserve0 + r.reserve1; } return t; }
    catch { return 0n; }
  }

  private async fetchAverageGas(): Promise<bigint> { return 0n; }
  private async fetchReserveChange(_address: string): Promise<bigint> { return 0n; }

  private evaluateCondition(condition: AlertCondition, current: bigint, threshold: bigint): boolean {
    switch (condition) {
      case 'price_above': case 'volume_above': case 'gas_above': return current >= threshold;
      case 'price_below': case 'liquidity_below': return current <= threshold;
      case 'reserve_change': return current >= threshold;
      default: return false;
    }
  }
}

export class AlertModule {
  private client: CoralSwapClient;
  private oracle: OracleModule;
  private liquidity: LiquidityModule;
  private listeners: Map<string, Array<(event: AlertEvent) => void>> = new Map();
  private rules: Map<string, AlertInstance> = new Map();
  private alertsV2: Map<string, StoredAlertV2> = new Map();
  private thresholdPriceAlerts: Map<string, ThresholdPriceAlert> = new Map();
  private thresholdILAlerts: Map<string, ThresholdILAlert> = new Map();
  private oracleAddress?: string;

  constructor(client: CoralSwapClient, oracleAddress?: string) {
    this.client = client;
    this.oracle = new OracleModule(client);
    this.liquidity = new LiquidityModule(client);
    this.oracleAddress = oracleAddress;
  }

  async create(params: CreateAlertParams): Promise<AlertInstance> {
    if (!params.name.trim()) {
      throw new ValidationError('Alert name must not be empty');
    }
    if (params.monitoredAddresses.length === 0) {
      throw new ValidationError('At least one monitored address is required');
    }
    if (params.threshold <= 0n) {
      throw new ValidationError('Threshold must be a positive value');
    }

    const now = Math.floor(Date.now() / 1000);
    const id = this.generateId();

    const instance: AlertInstance = {
      id,
      config: {
        name: params.name,
        description: params.description,
        condition: params.condition,
        threshold: params.threshold,
        severity: params.severity,
        frequency: params.frequency ?? 'interval',
        cooldownSeconds: params.cooldownSeconds ?? 900,
        monitoredAddresses: params.monitoredAddresses,
        enabled: params.enabled ?? true,
      },
      status: 'active',
      fireCount: 0,
      lastEvaluatedAt: now,
    };

    this.rules.set(id, instance);
    return instance;
  }

  async get(id: string): Promise<AlertInstance | null> {
    return this.rules.get(id) ?? null;
  }

  async list(status?: AlertStatus): Promise<AlertInstance[]> {
    const all = Array.from(this.rules.values());
    if (status) {
      return all.filter((a) => a.status === status);
    }
    return all;
  }

  async update(id: string, params: UpdateAlertParams): Promise<AlertInstance> {
    const existing = this.rules.get(id);
    if (!existing) {
      throw new CoralSwapSDKError(
        'ALERT_NOT_FOUND',
        `Alert ${id} not found`,
        { alertId: id },
      );
    }

    const config: AlertConfig = {
      ...existing.config,
      ...(params.name !== undefined && { name: params.name }),
      ...(params.description !== undefined && { description: params.description }),
      ...(params.severity !== undefined && { severity: params.severity }),
      ...(params.condition !== undefined && { condition: params.condition }),
      ...(params.threshold !== undefined && { threshold: params.threshold }),
      ...(params.frequency !== undefined && { frequency: params.frequency }),
      ...(params.cooldownSeconds !== undefined && { cooldownSeconds: params.cooldownSeconds }),
      ...(params.monitoredAddresses !== undefined && {
        monitoredAddresses: params.monitoredAddresses,
      }),
    };

    const updated: AlertInstance = {
      ...existing,
      config,
    };

    this.rules.set(id, updated);
    return updated;
  }

  async delete(id: string): Promise<boolean> {
    return this.rules.delete(id);
  }

  async acknowledge(id: string): Promise<AlertInstance> {
    return this.transitionStatus(id, 'acknowledged', ['fired']);
  }

  async resolve(id: string): Promise<AlertInstance> {
    return this.transitionStatus(id, 'resolved', ['fired', 'acknowledged']);
  }

  async pause(id: string): Promise<AlertInstance> {
    return this.transitionStatus(id, 'paused', ['active', 'fired', 'acknowledged']);
  }

  async resume(id: string): Promise<AlertInstance> {
    return this.transitionStatus(id, 'active', ['paused']);
  }

  async archive(id: string): Promise<AlertInstance> {
    return this.transitionStatus(id, 'archived', [
      'active', 'fired', 'acknowledged', 'resolved', 'paused',
    ]);
  }

  async getSummary(): Promise<AlertSummary> {
    const all = Array.from(this.rules.values());
    const now = Math.floor(Date.now() / 1000);
    const oneDayAgo = now - 86400;

    const bySeverity: Record<string, number> = {};
    const byStatus: Record<string, number> = {};
    let firedLast24h = 0;

    for (const alert of all) {
      const sev = alert.config.severity;
      bySeverity[sev] = (bySeverity[sev] ?? 0) + 1;

      const st = alert.status;
      byStatus[st] = (byStatus[st] ?? 0) + 1;

      if (
        alert.status === 'fired' &&
        alert.lastFiredAt &&
        alert.lastFiredAt >= oneDayAgo
      ) {
        firedLast24h++;
      }
    }

    return {
      total: all.length,
      bySeverity: bySeverity as AlertSummary['bySeverity'],
      byStatus: byStatus as AlertSummary['byStatus'],
      firedLast24h,
    };
  }

  on(event: 'fired', handler: (event: AlertEvent) => void): () => void {
    if (!this.listeners.has(event)) {
      this.listeners.set(event, []);
    }
    this.listeners.get(event)!.push(handler);

    return () => {
      const handlers = this.listeners.get(event);
      if (handlers) {
        const idx = handlers.indexOf(handler);
        if (idx !== -1) handlers.splice(idx, 1);
      }
    };
  }

  /**
   * Poll alert checks on an interval for long-running monitoring.
   *
   * When `targetAddress` is provided, only that address is checked each tick.
   * Otherwise every distinct V2 alert target is checked. Errors during a tick
   * are swallowed so a single failed check cannot tear down the subscription.
   *
   * @param intervalMs - Polling interval in milliseconds (default `5000`).
   * @param targetAddress - Optional pair/account address to check exclusively.
   * @returns An unsubscribe function that clears the timer. Idempotent.
   */
  startPolling(intervalMs = 5000, targetAddress?: string): () => void {
    if (
      typeof intervalMs !== 'number' ||
      Number.isNaN(intervalMs) ||
      !Number.isFinite(intervalMs) ||
      intervalMs <= 0
    ) {
      throw new ValidationError('intervalMs must be a positive number', { intervalMs });
    }

    let active = true;

    const poll = async () => {
      if (!active) return;
      try {
        if (targetAddress) {
          await this.checkAlerts(targetAddress);
          return;
        }

        const targets = new Set<string>();
        for (const stored of this.alertsV2.values()) {
          targets.add(stored.target);
        }
        for (const target of targets) {
          if (!active) return;
          await this.checkAlerts(target);
        }
      } catch {
        // Keep the subscription alive across transient evaluation errors.
      }
    };

    poll();
    const timer = setInterval(poll, intervalMs);

    return () => {
      active = false;
      clearInterval(timer);
    };
  }

  protected emit(event: AlertEvent): void {
    const handlers = this.listeners.get('fired');
    if (handlers) {
      for (const handler of handlers) {
        try {
          handler(event);
        } catch {
          // Swallow listener errors to avoid breaking the chain
        }
      }
    }
  }

  // V2 API methods

  async createAlert(config: AlertConfigV2): Promise<string> {
    this.validateAlertConfigV2(config);
    const id = generateIdV2();
    this.alertsV2.set(id, {
      kind: 'generic',
      id,
      config,
      target: config.target,
      createdAt: Date.now(),
    });
    return id;
  }

  async createPriceAlert(config: PriceAlertConfig): Promise<string> {
    this.validatePriceAlertConfig(config);
    const id = generateIdV2();
    this.alertsV2.set(id, {
      kind: 'price',
      id,
      config,
      target: config.pairAddress,
      createdAt: Date.now(),
    });
    return id;
  }

  async createILAlert(params: ILAlertParams | ILAlertConfig): Promise<string> {
    if ('maxILPercent' in params) {
      return this.createThresholdILAlert(params);
    }

    const config = params;
    this.validateILAlertConfig(config);
    const id = generateIdV2();
    this.alertsV2.set(id, {
      kind: 'il',
      id,
      config,
      target: config.pairAddress,
      createdAt: Date.now(),
    });
    return id;
  }

  async checkAlerts(address: string): Promise<Alert[]> {
    const results: Alert[] = [];
    const targetAlerts = Array.from(this.alertsV2.values())
      .filter(a => a.target === address && a.triggeredAt === undefined);

    for (const stored of targetAlerts) {
      const alert = await this.checkStoredAlert(stored);
      if (alert.triggered) {
        stored.triggeredAt = Date.now();
        results.push(alert);
      }
    }

    return results;
  }

  deleteAlert(alertId: string): void {
    if (!this.alertsV2.has(alertId)) {
      throw new ValidationError(`Alert not found: ${alertId}`);
    }
    this.alertsV2.delete(alertId);
  }

  async checkPriceAlert(
    config: PriceAlertConfig,
    id: string,
  ): Promise<PriceAlert> {
    this.validatePriceAlertConfig(config);

    const currentPrice = await this.getPoolPrice(
      config.pairAddress,
      config.tokenIn,
      config.tokenOut,
    );

    const triggered = config.direction === 'above'
      ? currentPrice >= config.thresholdPrice
      : currentPrice <= config.thresholdPrice;
    const status: AlertStatusV2 = triggered ? 'triggered' : 'active';

    return { id, type: 'price', config, currentPrice, status, triggered };
  }

  async checkILAlert(
    config: ILAlertConfig,
    id: string,
  ): Promise<ILAlert> {
    this.validateILAlertConfig(config);

    const pair = this.client.pair(config.pairAddress);
    const tokens = await pair.getTokens();

    this.validatePairTokens(tokens, config.tokenA, config.tokenB);

    const isAToken0 = tokens.token0 === config.tokenA;
    
    // Try to use TWAP (manipulation-resistant) first
    const twap = await this.oracle.getTWAP(config.pairAddress);
    let currentPrice: bigint;

    if (twap) {
      // TWAP is available - use it instead of spot price
      currentPrice = isAToken0 ? twap.price0TWAP : twap.price1TWAP;
    } else {
      // Fallback to spot price if TWAP not yet available
      const { reserve0, reserve1 } = await pair.getReserves();

      if (reserve0 === 0n || reserve1 === 0n) {
        throw new InsufficientLiquidityError('Pool has no liquidity');
      }

      const reserveA = isAToken0 ? reserve0 : reserve1;
      const reserveB = isAToken0 ? reserve1 : reserve0;
      currentPrice = (reserveB * PRICE_SCALE) / reserveA;
    }

    const priceRatio = this.computePriceRatio(currentPrice, config.referencePrice);
    const currentILBps = this.computeImpermanentLossBps(priceRatio);

    const triggered = currentILBps >= config.maxImpermanentLossBps;
    const status: AlertStatusV2 = triggered ? 'triggered' : 'active';

    return {
      id,
      type: 'il',
      config,
      currentILBps,
      currentPrice,
      status,
      triggered,
    };
  }

  async checkHealthAlert(
    config: HealthAlertConfig,
    id: string,
  ): Promise<HealthAlert> {
    validateAddress(config.pairAddress, 'pairAddress');

    const pair = this.client.pair(config.pairAddress);
    const { reserve0, reserve1 } = await pair.getReserves();

    if (reserve0 === 0n || reserve1 === 0n) {
      throw new InsufficientLiquidityError('Pool has no liquidity');
    }

    const currentHealthScore = this.computeHealthScore(reserve0, reserve1);
    const status: AlertStatusV2 = 'active';
    const triggered = false;

    return { id, type: 'health', config, currentHealthScore, status, triggered };
  }

  async checkVolumeAlert(
    config: VolumeAlertConfig,
    id: string,
  ): Promise<VolumeAlert> {
    validateAddress(config.pairAddress, 'pairAddress');

    const pair = this.client.pair(config.pairAddress);
    const { reserve0, reserve1 } = await pair.getReserves();

    if (reserve0 === 0n || reserve1 === 0n) {
      throw new InsufficientLiquidityError('Pool has no liquidity');
    }

    const currentVolume = reserve0 + reserve1;
    const status: AlertStatusV2 = 'active';
    const triggered = false;

    return { id, type: 'volume', config, currentVolume, status, triggered };
  }

  private async checkStoredAlert(stored: StoredAlertV2): Promise<Alert> {
    switch (stored.kind) {
      case 'price':
        return this.checkPriceAlert(stored.config, stored.id);
      case 'il':
        return this.checkILAlert(stored.config, stored.id);
      case 'generic':
        return this.checkGenericStoredAlert(stored);
    }
  }

  private async checkGenericStoredAlert(
    stored: StoredGenericAlertV2,
  ): Promise<Alert> {
    switch (stored.config.type) {
      case 'price':
        return this.checkPriceFromStored(stored);
      case 'il':
        return this.checkILFromStored(stored);
      case 'health':
        return this.checkHealthFromStored(stored);
      case 'volume':
        return this.checkVolumeFromStored(stored);
    }
  }

  private async checkPriceFromStored(
    stored: StoredGenericAlertV2,
  ): Promise<PriceAlert> {
    const { target, threshold, direction } = stored.config;
    const pair = this.client.pair(target);
    const tokens = await pair.getTokens();

    const priceConfig: PriceAlertConfig = {
      tokenIn: tokens.token0,
      tokenOut: tokens.token1,
      pairAddress: target,
      thresholdPrice: BigInt(Math.round(threshold * 1_000_000_000_000_000)) * 1000n,
      direction,
    };

    return this.checkPriceAlert(priceConfig, stored.id);
  }

  private async checkILFromStored(stored: StoredGenericAlertV2): Promise<ILAlert> {
    const { target, threshold } = stored.config;
    const pair = this.client.pair(target);
    const tokens = await pair.getTokens();

    const { reserve0, reserve1 } = await pair.getReserves();

    if (reserve0 === 0n || reserve1 === 0n) {
      throw new InsufficientLiquidityError('Pool has no liquidity');
    }

    const referencePrice = (reserve1 * PRICE_SCALE) / reserve0;

    const ilConfig: ILAlertConfig = {
      tokenA: tokens.token0,
      tokenB: tokens.token1,
      pairAddress: target,
      referencePrice,
      maxImpermanentLossBps: Math.round(threshold),
    };

    return this.checkILAlert(ilConfig, stored.id);
  }

  private async checkHealthFromStored(
    stored: StoredGenericAlertV2,
  ): Promise<HealthAlert> {
    const { target } = stored.config;
    const config: HealthAlertConfig = { pairAddress: target };
    return this.checkHealthAlert(config, stored.id);
  }

  private async checkVolumeFromStored(
    stored: StoredGenericAlertV2,
  ): Promise<VolumeAlert> {
    const { target } = stored.config;
    const config: VolumeAlertConfig = { pairAddress: target };
    return this.checkVolumeAlert(config, stored.id);
  }

  private validateAlertConfigV2(config: AlertConfigV2): void {
    validateAddress(config.target, 'target');

    if (config.type === 'il') {
      this.validateBps(config.threshold, 'threshold');
    } else if (config.type === 'health') {
      this.validateBps(config.threshold, 'threshold');
    } else if (config.type === 'price') {
      if (config.threshold <= 0) {
        throw new InvalidThresholdError(config.type, config.threshold, 0, Infinity);
      }
    } else if (config.type === 'volume') {
      if (config.threshold <= 0) {
        throw new InvalidThresholdError(config.type, config.threshold, 0, Infinity);
      }
    }

    this.validateDirection(config.direction);
  }

  private validatePriceAlertConfig(config: PriceAlertConfig): void {
    validateAddress(config.tokenIn, 'tokenIn');
    validateAddress(config.tokenOut, 'tokenOut');
    validateAddress(config.pairAddress, 'pairAddress');
    validateDistinctTokens(config.tokenIn, config.tokenOut);
    validatePositiveAmount(config.thresholdPrice, 'thresholdPrice');
    this.validateDirection(config.direction);
  }

  private validateILAlertConfig(config: ILAlertConfig): void {
    validateAddress(config.tokenA, 'tokenA');
    validateAddress(config.tokenB, 'tokenB');
    validateAddress(config.pairAddress, 'pairAddress');
    validateDistinctTokens(config.tokenA, config.tokenB);
    validatePositiveAmount(config.referencePrice, 'referencePrice');
    this.validateBps(config.maxImpermanentLossBps, 'maxImpermanentLossBps');
  }

  private async getPoolPrice(
    pairAddress: string,
    tokenIn: string,
    tokenOut: string,
  ): Promise<bigint> {
    const pair = this.client.pair(pairAddress);
    const tokens = await pair.getTokens();

    this.validatePairTokens(tokens, tokenIn, tokenOut);

    // Try to use TWAP (manipulation-resistant) first
    const twap = await this.oracle.getTWAP(pairAddress);
    if (twap) {
      // TWAP is available - use it instead of spot price
      const isTokenInToken0 = tokens.token0 === tokenIn;
      return isTokenInToken0 ? twap.price0TWAP : twap.price1TWAP;
    }

    // Fallback to spot price if TWAP not yet available
    // (needs at least MIN_TWAP_WINDOW_SECONDS of observations)
    const { reserve0, reserve1 } = await pair.getReserves();

    if (reserve0 === 0n || reserve1 === 0n) {
      throw new InsufficientLiquidityError('Pool has no liquidity');
    }

    const isTokenInToken0 = tokens.token0 === tokenIn;
    const reserveIn = isTokenInToken0 ? reserve0 : reserve1;
    const reserveOut = isTokenInToken0 ? reserve1 : reserve0;

    return (reserveOut * PRICE_SCALE) / reserveIn;
  }

  private computePriceRatio(
    currentPrice: bigint,
    referencePrice: bigint,
  ): bigint {
    return (currentPrice * PRICE_SCALE) / referencePrice;
  }

  private computeImpermanentLossBps(priceRatio: bigint): number {
    if (priceRatio <= 0n) return 0;

    const sqrtRatio = this.sqrt(priceRatio);
    const numerator = 2n * sqrtRatio * PRICE_SCALE_SQRT * BPS;
    const denominator = PRICE_SCALE + priceRatio;

    if (denominator === 0n) return 0;

    const poolFractionBps = numerator / denominator;
    const lossBps = poolFractionBps >= BPS ? 0 : Number(BPS - poolFractionBps);
    return lossBps;
  }

  private computeHealthScore(reserve0: bigint, reserve1: bigint): number {
    if (reserve0 === 0n || reserve1 === 0n) return 0;

    const smaller = reserve0 < reserve1 ? reserve0 : reserve1;
    const larger = reserve0 < reserve1 ? reserve1 : reserve0;

    return Number((smaller * BPS) / larger);
  }

  private validatePairTokens(
    tokens: { token0: string; token1: string },
    tokenA: string,
    tokenB: string,
  ): void {
    const hasA = tokens.token0 === tokenA || tokens.token1 === tokenA;
    const hasB = tokens.token0 === tokenB || tokens.token1 === tokenB;

    if (!hasA || !hasB) {
      throw new ValidationError('tokens do not match pair tokens', {
        tokenA,
        tokenB,
        token0: tokens.token0,
        token1: tokens.token1,
      });
    }
  }

  private validateDirection(direction: string): void {
    if (direction !== 'above' && direction !== 'below') {
      throw new ValidationError('direction must be above or below', { direction });
    }
  }

  private validateBps(value: number, name: string): void {
    if (!Number.isInteger(value) || value < 0 || value > Number(BPS)) {
      throw new ValidationError(`${name} must be an integer between 0 and 10000`, {
        [name]: value,
      });
    }
  }

  private sqrt(value: bigint): bigint {
    if (value < 0n) return 0n;
    if (value === 0n) return 0n;
    let x = value;
    let y = (x + 1n) / 2n;
    while (y < x) {
      x = y;
      y = (x + value / x) / 2n;
    }
    return x;
  }

  private generateId(): string {
    return `alert_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
  }

  private async transitionStatus(
    id: string,
    target: AlertStatus,
    allowedFrom: AlertStatus[],
  ): Promise<AlertInstance> {
    const instance = this.rules.get(id);
    if (!instance) {
      throw new CoralSwapSDKError(
        'ALERT_NOT_FOUND',
        `Alert ${id} not found`,
        { alertId: id },
      );
    }
    if (!allowedFrom.includes(instance.status)) {
      throw new CoralSwapSDKError(
        'INVALID_ALERT_TRANSITION',
        `Cannot transition alert ${id} from ${instance.status} to ${target}`,
        {
          alertId: id,
          currentStatus: instance.status,
          targetStatus: target,
        },
      );
    }

    const updated: AlertInstance = {
      ...instance,
      status: target,
    };

    if (target === 'fired') {
      updated.lastFiredAt = Math.floor(Date.now() / 1000);
      updated.fireCount = instance.fireCount + 1;
    }

    this.rules.set(id, updated);
    return updated;
  }

  // ---------------------------------------------------------------------------
  // Threshold-based price alerts with RedStone oracle
  // ---------------------------------------------------------------------------

  /**
   * Create a threshold-based price alert that triggers when a token price
   * crosses above or below a target USD price.
   *
   * Uses RedStone oracle for price checks. Implements hysteresis to prevent
   * re-triggering until the price crosses back and returns.
   *
   * @param params - Price alert parameters
   * @returns The unique alert ID
   * @throws {ValidationError} If targetPriceUSD is not positive, addresses are invalid,
   *   or direction is invalid
   */
  async createThresholdPriceAlert(params: PriceAlertParams): Promise<string> {
    validateAddress(params.tokenAddress, 'tokenAddress');
    
    if (params.targetPriceUSD <= 0n) {
      throw new ValidationError('targetPriceUSD must be a positive value', {
        targetPriceUSD: params.targetPriceUSD.toString(),
      });
    }

    if (params.direction !== 'above' && params.direction !== 'below') {
      throw new ValidationError('direction must be "above" or "below"', {
        direction: params.direction,
      });
    }

    if (params.pairAddress) {
      validateAddress(params.pairAddress, 'pairAddress');
    }

    const id = `price_alert_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const now = Date.now();

    const alert: ThresholdPriceAlert = {
      id,
      tokenAddress: params.tokenAddress,
      targetPriceUSD: params.targetPriceUSD,
      direction: params.direction,
      pairAddress: params.pairAddress,
      label: params.label,
      createdAt: now,
      hasCrossedBack: true,
      status: 'active',
    };

    this.thresholdPriceAlerts.set(id, alert);
    return id;
  }

  /**
   * Get all active price alerts for a specific token address.
   *
   * @param address - Token address to filter alerts by
   * @returns Array of threshold price alerts for the token
   */
  async getPriceAlerts(address: string): Promise<ThresholdPriceAlert[]> {
    validateAddress(address, 'address');
    
    const alerts = Array.from(this.thresholdPriceAlerts.values())
      .filter(alert => alert.tokenAddress.toLowerCase() === address.toLowerCase());
    
    return alerts;
  }

  /**
   * Check all threshold price alerts and trigger those that meet their conditions.
   * Implements hysteresis: alerts only trigger once per price crossing.
   *
   * @returns Array of triggered alert IDs
   */
  async checkThresholdPriceAlerts(): Promise<string[]> {
    const triggered: string[] = [];

    for (const [id, alert] of this.thresholdPriceAlerts) {
      try {
        const currentPrice = await this.getTokenPriceUSD(alert.tokenAddress, alert.pairAddress);
        
        const shouldTrigger = this.evaluateThresholdCondition(
          currentPrice,
          alert.targetPriceUSD,
          alert.direction,
          alert.hasCrossedBack,
          alert.lastKnownPrice,
        );

        // Update last known price for hysteresis tracking
        const updatedAlert: ThresholdPriceAlert = {
          ...alert,
          lastKnownPrice: currentPrice,
        };

        // Only process active alerts for triggering
        if (alert.status === 'active') {
          if (shouldTrigger) {
            updatedAlert.status = 'triggered';
            updatedAlert.lastTriggeredAt = Date.now();
            updatedAlert.hasCrossedBack = false;
            triggered.push(id);
          } else {
            // Check if price has crossed back (reset hysteresis)
            const hasCrossedBack = this.checkCrossBack(
              currentPrice,
              alert.targetPriceUSD,
              alert.direction,
              alert.lastKnownPrice,
            );
            updatedAlert.hasCrossedBack = hasCrossedBack;
          }
        } else {
          // For triggered alerts, check if price has crossed back to reset
          const hasCrossedBack = this.checkCrossBack(
            currentPrice,
            alert.targetPriceUSD,
            alert.direction,
            alert.lastKnownPrice,
          );
          updatedAlert.hasCrossedBack = hasCrossedBack;
          
          if (hasCrossedBack) {
            updatedAlert.status = 'active';
          }
        }

        this.thresholdPriceAlerts.set(id, updatedAlert);
      } catch {
        // Skip alerts that fail to fetch price (e.g., oracle unavailable)
        continue;
      }
    }

    return triggered;
  }

  /**
   * Delete a threshold price alert by ID.
   *
   * @param alertId - The alert ID to delete
   * @returns true if the alert was deleted, false if not found
   */
  deletePriceAlert(alertId: string): boolean {
    return this.thresholdPriceAlerts.delete(alertId);
  }

  /**
   * Get a specific threshold price alert by ID.
   *
   * @param alertId - The alert ID to retrieve
   * @returns The alert or null if not found
   */
  getPriceAlert(alertId: string): ThresholdPriceAlert | null {
    return this.thresholdPriceAlerts.get(alertId) ?? null;
  }

  // ---------------------------------------------------------------------------
  // Threshold-based impermanent-loss alerts
  // ---------------------------------------------------------------------------

  /**
   * Create a threshold-based impermanent-loss alert that triggers when the
   * pair's impermanent loss exceeds a tolerable percentage.
   *
   * The loss is computed by {@link LiquidityModule.calculateIL} from the drift
   * of the pair's price ratio. The reference price ratio is captured on the
   * first evaluation, so the alert measures divergence from that point onward.
   *
   * @param params - IL alert parameters
   * @returns The unique alert ID
   * @throws {ValidationError} If `pairAddress` is invalid or `checkIntervalMs` is not a positive number
   * @throws {InvalidThresholdError} If `maxILPercent` is outside the 0.1-50 range
   */
  private async createThresholdILAlert(params: ILAlertParams): Promise<string> {
    validateAddress(params.pairAddress, 'pairAddress');

    if (
      typeof params.maxILPercent !== 'number' ||
      Number.isNaN(params.maxILPercent) ||
      params.maxILPercent < MIN_IL_PERCENT ||
      params.maxILPercent > MAX_IL_PERCENT
    ) {
      throw new InvalidThresholdError('il', params.maxILPercent, MIN_IL_PERCENT, MAX_IL_PERCENT);
    }

    if (
      params.checkIntervalMs !== undefined &&
      (typeof params.checkIntervalMs !== 'number' ||
        Number.isNaN(params.checkIntervalMs) ||
        !Number.isFinite(params.checkIntervalMs) ||
        params.checkIntervalMs <= 0)
    ) {
      throw new ValidationError('checkIntervalMs must be a positive number', {
        checkIntervalMs: params.checkIntervalMs,
      });
    }

    const id = `il_alert_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    const alert: ThresholdILAlert = {
      id,
      pairAddress: params.pairAddress,
      maxILPercent: params.maxILPercent,
      checkIntervalMs: params.checkIntervalMs ?? DEFAULT_IL_CHECK_INTERVAL_MS,
      createdAt: Date.now(),
      status: 'active',
    };

    this.thresholdILAlerts.set(id, alert);
    return id;
  }

  /**
   * Get all stored IL alerts for a specific pair address.
   *
   * Each returned alert carries `currentILPercent`, the impermanent loss
   * observed by the most recent evaluation.
   *
   * @param address - Pair address to filter alerts by
   * @returns Array of IL alerts watching that pair
   */
  async getILAlerts(address: string): Promise<ThresholdILAlert[]> {
    validateAddress(address, 'address');

    return Array.from(this.thresholdILAlerts.values())
      .filter(alert => alert.pairAddress.toLowerCase() === address.toLowerCase());
  }

  /**
   * Check all threshold IL alerts and trigger those whose impermanent loss
   * exceeds the configured percentage.
   *
   * Each alert is evaluated at most once per its `checkIntervalMs` (60
   * seconds by default). The loss is computed with
   * {@link LiquidityModule.calculateIL} against the reference price ratio
   * captured on the alert's first evaluation.
   *
   * @returns Array of triggered alert IDs
   */
  async checkILAlerts(): Promise<string[]> {
    const triggered: string[] = [];
    const now = Date.now();

    for (const [id, alert] of this.thresholdILAlerts) {
      if (
        alert.lastCheckedAt !== undefined &&
        now - alert.lastCheckedAt < alert.checkIntervalMs
      ) {
        continue;
      }

      try {
        const currentPrice = await this.fetchPairPriceRatio(alert.pairAddress);
        const referencePrice = alert.referencePrice ?? currentPrice;
        const il = this.liquidity.calculateIL(referencePrice, currentPrice);

        const updatedAlert: ThresholdILAlert = {
          ...alert,
          referencePrice,
          currentILPercent: il.ilPercent,
          lastCheckedAt: now,
        };

        if (alert.status === 'active' && il.ilPercent >= alert.maxILPercent) {
          updatedAlert.status = 'triggered';
          updatedAlert.lastTriggeredAt = now;
          triggered.push(id);
        }

        this.thresholdILAlerts.set(id, updatedAlert);
      } catch {
        // Skip alerts whose pair cannot be read (e.g., empty reserves)
        continue;
      }
    }

    return triggered;
  }

  /**
   * Fetch a pair's current price ratio from its live reserves.
   *
   * @param pairAddress - Pair contract address
   * @returns Price of token1 in token0, scaled by `PRECISION.PRICE_SCALE`
   * @throws {InsufficientLiquidityError} If the pool has no liquidity
   */
  private async fetchPairPriceRatio(pairAddress: string): Promise<bigint> {
    const pair = this.client.pair(pairAddress);
    const { reserve0, reserve1 } = await pair.getReserves();

    if (reserve0 === 0n || reserve1 === 0n) {
      throw new InsufficientLiquidityError('Pool has no liquidity');
    }

    return (reserve1 * PRECISION.PRICE_SCALE) / reserve0;
  }

  // ---------------------------------------------------------------------------
  // Private helpers for threshold price alerts
  // ---------------------------------------------------------------------------

  /**
   * Fetch the current USD price for a token using RedStone oracle.
   * Falls back to pair spot price if oracle is unavailable and pairAddress is provided.
   *
   * @param tokenAddress - Token address to fetch price for
   * @param pairAddress - Optional pair address for spot price fallback
   * @returns Current price in USD (scaled by 10^8)
   * @throws {ValidationError} If price cannot be fetched from any source
   */
  private async getTokenPriceUSD(tokenAddress: string, pairAddress?: string): Promise<bigint> {
    // Try RedStone oracle first if available
    if (this.oracleAddress) {
      try {
        return await this.fetchRedStonePrice(tokenAddress);
      } catch {
        // Fall through to spot price if oracle fails
      }
    }

    // Fall back to spot price from pair if available
    if (pairAddress) {
      return await this.fetchSpotPriceFromPair(pairAddress, tokenAddress);
    }

    throw new ValidationError(
      'Cannot fetch price: no oracle address or pair address provided',
      { tokenAddress },
    );
  }

  /**
   * Fetch price from RedStone oracle contract.
   * This is a simplified implementation - in production you would need to
   * implement the actual RedStone contract call similar to StopLossModule.
   *
   * @param tokenAddress - Token address to fetch price for
   * @returns Price in USD (scaled by 10^8)
   */
  private async fetchRedStonePrice(tokenAddress: string): Promise<bigint> {
    if (!this.oracleAddress) {
      throw new ValidationError('RedStone oracle address not configured');
    }

    // TODO: Implement actual RedStone oracle contract call
    // This would be similar to StopLossModule.getOraclePrice
    // For now, throw error to indicate oracle needs to be properly integrated
    throw new ValidationError(
      'RedStone oracle integration not fully implemented - requires oracle contract address and asset symbol mapping',
      { tokenAddress, oracleAddress: this.oracleAddress },
    );
  }

  /**
   * Fetch spot price from a pair contract as fallback.
   *
   * @param pairAddress - Pair address to fetch spot price from
   * @param tokenAddress - Token address to quote the price for
   * @returns Approximate USD price (scaled by 10^8)
   */
  private async fetchSpotPriceFromPair(
    pairAddress: string,
    tokenAddress: string,
  ): Promise<bigint> {
    const pair = this.client.pair(pairAddress);
    const tokens = await pair.getTokens();
    const { reserve0, reserve1 } = await pair.getReserves();

    if (reserve0 === 0n || reserve1 === 0n) {
      throw new InsufficientLiquidityError('Pool has no liquidity');
    }

    const isTokenToken0 = tokens.token0 === tokenAddress;
    const otherToken = isTokenToken0 ? tokens.token1 : tokens.token0;
    this.validatePairTokens(tokens, tokenAddress, otherToken);

    const reserveToken = isTokenToken0 ? reserve0 : reserve1;
    const reserveQuote = isTokenToken0 ? reserve1 : reserve0;

    // Return price of tokenAddress in its paired token, using USD canonical scale
    return (reserveQuote * USD_SCALE) / reserveToken;
  }

  /**
   * Evaluate whether a threshold alert should trigger based on current price,
   * target price, direction, and hysteresis state.
   *
   * @param currentPrice - Current token price
   * @param targetPrice - Target threshold price
   * @param direction - 'above' or 'below'
   * @param hasCrossedBack - Whether price has crossed back after last trigger
   * @param lastKnownPrice - Last known price for hysteresis
   * @returns true if alert should trigger
   */
  private evaluateThresholdCondition(
    currentPrice: bigint,
    targetPrice: bigint,
    direction: 'above' | 'below',
    hasCrossedBack: boolean,
    lastKnownPrice?: bigint,
  ): boolean {
    // Basic condition check
    const conditionMet = direction === 'above'
      ? currentPrice >= targetPrice
      : currentPrice <= targetPrice;

    // Hysteresis: only trigger if crossed back (or first time)
    if (!hasCrossedBack) {
      return false;
    }

    // Additional check: ensure we're actually crossing the threshold
    // (not just staying on the same side)
    if (lastKnownPrice !== undefined) {
      const wasAbove = lastKnownPrice >= targetPrice;

      // Trigger only if we crossed the threshold
      if (direction === 'above' && wasAbove) {
        return false; // Already above, no crossing
      }
      if (direction === 'below' && !wasAbove) {
        return false; // Already below, no crossing
      }
    }

    return conditionMet;
  }

  /**
   * Check if price has crossed back after triggering, allowing re-trigger.
   *
   * @param currentPrice - Current token price
   * @param targetPrice - Target threshold price
   * @param direction - 'above' or 'below'
   * @param lastKnownPrice - Last known price when triggered
   * @returns true if price has crossed back
   */
  private checkCrossBack(
    currentPrice: bigint,
    targetPrice: bigint,
    direction: 'above' | 'below',
    lastKnownPrice?: bigint,
  ): boolean {
    if (lastKnownPrice === undefined) {
      return true; // No previous state, assume ready to trigger
    }

    if (direction === 'above') {
      // For 'above' alerts, cross back means going below target
      return currentPrice < targetPrice && lastKnownPrice >= targetPrice;
    } else {
      // For 'below' alerts, cross back means going above target
      return currentPrice > targetPrice && lastKnownPrice <= targetPrice;
    }
  }
}

function generateIdV2(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
}

// Re-export types for public API
export type { PriceAlertParams, ThresholdPriceAlert, ILAlertParams, ThresholdILAlert } from '@/types/alerts';
