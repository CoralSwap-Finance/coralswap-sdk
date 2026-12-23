import { CoralSwapClient } from "@/client";
import { ValidationError } from "@/errors";
import { fromSorobanAmount } from "@/utils/amounts";
import { validateAddress } from "@/utils/validation";
import { EventCursor, decodeEventTopic, MIN_START_LEDGER } from "@/utils/event-cursor";
import {
  ledgerToApproxTime,
  LedgerHead,
  LEDGER_CLOSE_INTERVAL_SECONDS,
} from "@/utils/ledger";

/**
 * Options for exporting trade history.
 */
export interface ExportOptions {
  /** Output format: 'csv' (default) or 'json' */
  format?: "csv" | "json";
  /** Filter events from this date (inclusive) */
  fromDate?: Date;
  /** Filter events up to this date (inclusive) */
  toDate?: Date;
  /** IANA timezone string for date formatting (e.g. 'America/New_York'). Defaults to UTC. */
  timezone?: string;
}

/**
 * A single row in the tax report.
 */
export interface TaxReportRow {
  date: string;
  type: "swap" | "add_liquidity" | "remove_liquidity";
  tokenIn: string;
  amountIn: string;
  tokenOut: string;
  amountOut: string;
  fee: string;
  usdValue: string;
  txHash: string;
}

/** Cost-basis accounting method for lot consumption on disposal. */
export type CostBasisMethod = "fifo" | "lifo";

/** Where an acquired tax lot came from. */
export type TaxLotSource = "swap" | "lp-reward" | "staking-reward";

/**
 * An open (not yet fully disposed) acquisition lot of a token.
 *
 * `amount` is the raw stroop-denominated quantity still held from this lot.
 * `costUSD` is the acquisition cost valued in the opposing swap leg — USD
 * when the opposing token is a USD stablecoin. Reward lots (LP and staking
 * rewards) carry a zero cost basis because Soroban has no native USD price
 * feed to value them at receipt.
 */
export interface TaxLot {
  acquiredAt: Date;
  amount: bigint;
  costUSD: number;
  source: TaxLotSource;
}

/**
 * Cost basis for a token position using FIFO or LIFO accounting.
 *
 * `totalAmount` is the raw stroop-denominated quantity across all open lots.
 * `totalCost` is the summed `costUSD` of those lots and `avgCostPerUnit` is
 * `totalCost / totalAmount` expressed per one whole token unit.
 */
export interface CostBasis {
  token: string;
  method: CostBasisMethod;
  totalCost: number;
  totalAmount: bigint;
  avgCostPerUnit: number;
  lots: TaxLot[];
  disposals: CostBasisDisposal[];
}

/**
 * A single disposal event with calculated gain/loss.
 */
export interface CostBasisDisposal {
  date: string;
  quantity: string;
  costBasis: string;
  salePrice: string;
  gain: string;
  loss: string;
  txHash: string;
}

/**
 * Capital gains calculation result.
 */
export interface CapitalGains {
  period: { start: string; end: string };
  shortTermGains: string;
  shortTermLosses: string;
  longTermGains: string;
  longTermLosses: string;
  totalGain: string;
  totalLoss: string;
  netGain: string;
}

/**
 * Options for cost basis calculations.
 */
export interface CostBasisOptions extends ExportOptions {}

const CSV_HEADERS = [
  "Date",
  "Type",
  "Token In",
  "Amount In",
  "Token Out",
  "Amount Out",
  "Fee",
  "USD Value",
  "Tx Hash",
];

const TOKEN_DECIMALS = 7;

/** Default ledger history window when no date range is provided (~1 day of ledgers). */
const DEFAULT_HISTORY_WINDOW = 86400 / LEDGER_CLOSE_INTERVAL_SECONDS;

/** Upper bound on events pulled per topic for a single report. */
const MAX_HISTORY_EVENTS = 200;

/**
 * Tax reporting module for CoralSwap.
 *
 * Exports swap and liquidity events as CSV or JSON for use with
 * CoinTracker, Koinly, TokenTax and similar tax tools.
 *
 * All amounts are in human-readable format (not raw stroops).
 * USD values are approximated at 0 when no price feed is available
 * (on-chain USD prices are not natively available on Soroban).
 *
 * @example
 * const tax = new TaxReportingModule(client);
 * const csv = await tax.exportTradeHistory('G...', { format: 'csv', fromDate: new Date('2024-01-01') });
 */
export class TaxReportingModule {
  private client: CoralSwapClient;

  constructor(client: CoralSwapClient) {
    this.client = client;
  }

  /**
   * Export full trade history (swaps + liquidity events) for an address.
   *
   * @param address - Stellar account address (G...) or contract address (C...)
   * @param options - Export format and date range options
   * @returns CSV string or JSON string depending on `options.format`
   */
  async exportTradeHistory(
    address: string,
    options: ExportOptions = {},
  ): Promise<string> {
    validateAddress(address, "address");

    const { format = "csv", fromDate, toDate, timezone = "UTC" } = options;

    const currentLedger = await this.client.getCurrentLedger();
    // Anchored against the chain head rather than clamped to ledger 0, which
    // is not a cursor the RPC accepts.
    const startLedger = Math.max(MIN_START_LEDGER, currentLedger - DEFAULT_HISTORY_WINDOW);
    // Reference head for approximating an event's close time when the RPC
    // response omits `ledgerClosedAt`. The chain head is ~now.
    const head: LedgerHead = {
      ledger: currentLedger,
      closeTime: Math.floor(Date.now() / 1000),
    };

    const [swapEvents, liquidityEvents] = await Promise.all([
      this.fetchSwapEvents(address, startLedger, head),
      this.fetchLiquidityEvents(address, startLedger, head),
    ]);

    const rows: TaxReportRow[] = [
      ...swapEvents,
      ...liquidityEvents,
    ].sort((a, b) => a.date.localeCompare(b.date));

    const filtered = rows.filter((row) => {
      const d = new Date(row.date);
      if (fromDate && d < fromDate) return false;
      if (toDate && d > toDate) return false;
      return true;
    });

    // Re-format dates using requested timezone
    const formatted = filtered.map((row) => ({
      ...row,
      date: formatDate(new Date(row.date), timezone),
    }));

    return format === "json"
      ? JSON.stringify(formatted, null, 2)
      : toCSV(formatted);
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  private async fetchSwapEvents(
    address: string,
    startLedger: number,
    head: LedgerHead,
  ): Promise<TaxReportRow[]> {
    const response = await this.fetchEvents(startLedger, ["swap"]);
    const rows: TaxReportRow[] = [];

    for (const ev of response) {
      const data = decodeMapEvent(ev.value);
      if (!data) continue;

      const sender = readAddress(data, "sender");
      if (sender && sender !== address) continue;

      const amountIn = readI128(data, "amount_in") ?? 0n;
      const amountOut = readI128(data, "amount_out") ?? 0n;
      const feeBps = readU32(data, "fee_bps") ?? 0;
      const feeAmount = (amountIn * BigInt(feeBps)) / 10000n;

      rows.push({
        date: eventDate(ev, head),
        type: "swap",
        tokenIn: readAddress(data, "token_in") ?? "",
        amountIn: fromSorobanAmount(amountIn, TOKEN_DECIMALS),
        tokenOut: readAddress(data, "token_out") ?? "",
        amountOut: fromSorobanAmount(amountOut, TOKEN_DECIMALS),
        fee: fromSorobanAmount(feeAmount, TOKEN_DECIMALS),
        usdValue: "0.00",
        txHash: ev.txHash ?? "",
      });
    }

    return rows;
  }

  private async fetchLiquidityEvents(
    address: string,
    startLedger: number,
    head: LedgerHead,
  ): Promise<TaxReportRow[]> {
    const [addEvents, removeEvents] = await Promise.all([
      this.fetchEvents(startLedger, ["add_liquidity"]),
      this.fetchEvents(startLedger, ["remove_liquidity"]),
    ]);

    const rows: TaxReportRow[] = [];

    for (const ev of [...addEvents, ...removeEvents]) {
      // Event topics are XDR ScVals: comparing them to a bare string always
      // failed, which silently reported every add_liquidity as a removal.
      const isAdd = decodeEventTopic(ev.topic?.[0]) === "add_liquidity";
      const data = decodeMapEvent(ev.value);
      if (!data) continue;

      const provider = readAddress(data, "provider");
      if (provider && provider !== address) continue;

      const amountA = readI128(data, "amount_a") ?? 0n;
      const amountB = readI128(data, "amount_b") ?? 0n;
      const tokenA = readAddress(data, "token_a") ?? "";
      const tokenB = readAddress(data, "token_b") ?? "";

      rows.push({
        date: eventDate(ev, head),
        type: isAdd ? "add_liquidity" : "remove_liquidity",
        tokenIn: tokenA,
        amountIn: fromSorobanAmount(amountA, TOKEN_DECIMALS),
        tokenOut: tokenB,
        amountOut: fromSorobanAmount(amountB, TOKEN_DECIMALS),
        fee: "0.0000000",
        usdValue: "0.00",
        txHash: ev.txHash ?? "",
      });
    }

    return rows;
  }

  /**
   * Calculate per-position cost basis for a token using FIFO or LIFO accounting.
   *
   * Acquisitions are sourced from swap receipts (`source: 'swap'`),
   * tokens returned by liquidity removals (`source: 'lp-reward'`) and
   * staking reward claims (`source: 'staking-reward'`). Disposals consume
   * open lots oldest-first for FIFO and newest-first for LIFO, including
   * partial consumption of a lot.
   *
   * Cost values are expressed in the opposing swap leg — USD when the
   * opposing token is a USD stablecoin. Reward lots carry a zero cost basis
   * because Soroban exposes no native USD price feed (see `exportTradeHistory`
   * for the same convention). Quantities are raw stroop-denominated bigints.
   *
   * @param address - Stellar account address
   * @param token - Token address to calculate cost basis for
   * @param method - Lot consumption method on disposal: 'fifo' or 'lifo'
   * @param options - Optional date range and timezone filters
   * @returns Cost basis with open lots, totals and per-disposal gain/loss
   * @throws {ValidationError} If an address is invalid or the method is unknown
   */
  async getCostBasis(
    address: string,
    token: string,
    method: CostBasisMethod = "fifo",
    options: CostBasisOptions = {},
  ): Promise<CostBasis> {
    validateAddress(address, "address");
    validateAddress(token, "token");
    if (method !== "fifo" && method !== "lifo") {
      throw new ValidationError(
        `method must be 'fifo' or 'lifo', got '${String(method)}'`,
        { method },
      );
    }

    const { fromDate, toDate, timezone = "UTC" } = options;

    const [history, rewardLots] = await Promise.all([
      this.exportTradeHistory(address, {
        format: "json",
        fromDate,
        toDate,
        timezone,
      }),
      this.fetchStakingRewardLots(address, token),
    ]);

    const rows = JSON.parse(history) as TaxReportRow[];

    // Build one chronological timeline of acquisitions and disposals so lot
    // consumption reflects the real order in which events happened, not the
    // order the RPC happened to return them in.
    type TimelineEntry =
      | { at: number; kind: "acquire"; lot: OpenLot }
      | {
          at: number;
          kind: "dispose";
          date: string;
          quantity: bigint;
          proceedsStroops: bigint;
          txHash: string;
        };

    const timeline: TimelineEntry[] = [];

    for (const row of rows) {
      const acquiredAt = new Date(row.date);
      const at = acquiredAt.getTime();

      if (row.type === "swap") {
        if (row.tokenOut === token) {
          const amount = parseAmountToStroops(row.amountOut);
          if (amount > 0n) {
            timeline.push({
              at,
              kind: "acquire",
              lot: {
                acquiredAt,
                amount,
                costStroops:
                  parseAmountToStroops(row.amountIn) +
                  parseAmountToStroops(row.fee),
                source: "swap",
              },
            });
          }
        } else if (row.tokenIn === token) {
          timeline.push({
            at,
            kind: "dispose",
            date: row.date,
            quantity: parseAmountToStroops(row.amountIn),
            proceedsStroops: parseAmountToStroops(row.amountOut),
            txHash: row.txHash,
          });
        }
      } else if (row.type === "remove_liquidity") {
        // Removing liquidity returns underlying tokens (withdrawn principal
        // plus accrued LP rewards). Track both legs as zero-basis reward lots.
        const legs: Array<[string, string]> = [
          [row.tokenIn, row.amountIn],
          [row.tokenOut, row.amountOut],
        ];
        for (const [rowToken, amountStr] of legs) {
          if (rowToken !== token) continue;
          const amount = parseAmountToStroops(amountStr);
          if (amount > 0n) {
            timeline.push({
              at,
              kind: "acquire",
              lot: {
                acquiredAt,
                amount,
                costStroops: 0n,
                source: "lp-reward",
              },
            });
          }
        }
      }
    }

    for (const lot of rewardLots) {
      timeline.push({ at: lot.acquiredAt.getTime(), kind: "acquire", lot });
    }

    timeline.sort((a, b) => a.at - b.at);

    const lots: OpenLot[] = [];
    const disposals: CostBasisDisposal[] = [];

    for (const entry of timeline) {
      if (entry.kind === "acquire") {
        lots.push(entry.lot);
        continue;
      }

      // Any unmatched disposal remainder had its acquisition outside the
      // history window (or arrived by transfer), so it carries no basis here.
      const matchedCostStroops = consumeLots(lots, entry.quantity, method);
      const gainStroops = entry.proceedsStroops - matchedCostStroops;

      disposals.push({
        date: entry.date,
        quantity: fromSorobanAmount(entry.quantity, TOKEN_DECIMALS),
        costBasis: fromSorobanAmount(matchedCostStroops, TOKEN_DECIMALS),
        salePrice: fromSorobanAmount(entry.proceedsStroops, TOKEN_DECIMALS),
        gain:
          gainStroops > 0n
            ? fromSorobanAmount(gainStroops, TOKEN_DECIMALS)
            : "0.0000000",
        loss:
          gainStroops < 0n
            ? fromSorobanAmount(-gainStroops, TOKEN_DECIMALS)
            : "0.0000000",
        txHash: entry.txHash,
      });
    }

    let totalAmount = 0n;
    let totalCostStroops = 0n;
    for (const lot of lots) {
      totalAmount += lot.amount;
      totalCostStroops += lot.costStroops;
    }

    const totalCost = stroopsToHumanNumber(totalCostStroops);
    const totalUnits = stroopsToHumanNumber(totalAmount);

    return {
      token,
      method,
      totalCost,
      totalAmount,
      avgCostPerUnit: totalAmount > 0n ? totalCost / totalUnits : 0,
      lots: lots.map((lot) => ({
        acquiredAt: lot.acquiredAt,
        amount: lot.amount,
        costUSD: stroopsToHumanNumber(lot.costStroops),
        source: lot.source,
      })),
      disposals,
    };
  }

  /**
   * Calculate capital gains/losses for a tax year.
   *
   * @param address - Stellar account address
   * @param taxYear - Tax year (e.g., 2024) or date range via options
   * @param options - Options including date range and timezone
   * @returns Capital gains categorized by short-term and long-term
   */
  async getCapitalGains(
    address: string,
    taxYear: number,
    options: ExportOptions = {},
  ): Promise<CapitalGains> {
    validateAddress(address, "address");

    const startDate =
      options.fromDate || new Date(`${taxYear}-01-01T00:00:00Z`);
    const endDate = options.toDate || new Date(`${taxYear}-12-31T23:59:59Z`);

    const history = await this.exportTradeHistory(address, {
      format: "json",
      fromDate: startDate,
      toDate: endDate,
      timezone: options.timezone,
    });

    const rows = JSON.parse(history) as TaxReportRow[];
    const holdingPeriods = new Map<string, { date: string; quantity: bigint; costBasis: bigint }[]>();

    let shortTermGains = 0n;
    let shortTermLosses = 0n;
    let longTermGains = 0n;
    let longTermLosses = 0n;

    for (const row of rows) {
      if (row.type === "swap") {
        if (!holdingPeriods.has(row.tokenOut)) {
          holdingPeriods.set(row.tokenOut, []);
        }
        const boughtQty = parseAmountToStroops(row.amountOut);
        const boughtCost = parseAmountToStroops(row.amountIn) + parseAmountToStroops(row.fee);
        holdingPeriods.get(row.tokenOut)!.push({
          date: row.date,
          quantity: boughtQty,
          costBasis: boughtCost,
        });

        if (holdingPeriods.has(row.tokenIn)) {
          const holdings = holdingPeriods.get(row.tokenIn)!;
          const disposalQty = parseAmountToStroops(row.amountIn);
          const saleProceeds = parseAmountToStroops(row.amountOut);

          for (let i = 0; i < holdings.length; i++) {
            if (disposalQty <= 0n) break;
            const holding = holdings[i];
            if (holding.quantity <= 0n) continue;

            const qty = disposalQty > holding.quantity ? holding.quantity : disposalQty;
            const holdingDate = new Date(holding.date);
            const disposalDate = new Date(row.date);
            const holdDays =
              (disposalDate.getTime() - holdingDate.getTime()) / (1000 * 60 * 60 * 24);
            const isLongTerm = holdDays > 365;

            const costBasisForQty = (qty * holding.costBasis) / holding.quantity;
            const proceedsForQty = (qty * saleProceeds) / disposalQty;
            const gain = proceedsForQty - costBasisForQty;

            if (isLongTerm) {
              if (gain > 0n) longTermGains += gain;
              else longTermLosses += -gain;
            } else {
              if (gain > 0n) shortTermGains += gain;
              else shortTermLosses += -gain;
            }

            holding.costBasis -= costBasisForQty;
            holding.quantity -= qty;
            if (holding.quantity <= 0n) {
              holdings.splice(i, 1);
              i--;
            }
          }
        }
      }
    }

    return {
      period: {
        start: startDate.toISOString().split("T")[0],
        end: endDate.toISOString().split("T")[0],
      },
      shortTermGains: fromSorobanAmount(shortTermGains, TOKEN_DECIMALS),
      shortTermLosses: fromSorobanAmount(shortTermLosses, TOKEN_DECIMALS),
      longTermGains: fromSorobanAmount(longTermGains, TOKEN_DECIMALS),
      longTermLosses: fromSorobanAmount(longTermLosses, TOKEN_DECIMALS),
      totalGain: fromSorobanAmount(shortTermGains + longTermGains, TOKEN_DECIMALS),
      totalLoss: fromSorobanAmount(shortTermLosses + longTermLosses, TOKEN_DECIMALS),
      netGain: fromSorobanAmount(
        shortTermGains + longTermGains - shortTermLosses - longTermLosses,
        TOKEN_DECIMALS
      ),
    };
  }

  /**
   * Fetch staking reward claims for a token as zero-basis acquisition lots.
   *
   * Reward claim events are recognised by the `claim_rewards` topic (the
   * staking contract method StakingModule.claimRewards invokes). The decoder
   * tolerates the field-name variants contracts use for the recipient, the
   * rewarded token and the amount; events that name neither a recipient nor
   * a reward token cannot be attributed to this address and are skipped.
   */
  private async fetchStakingRewardLots(
    address: string,
    token: string,
  ): Promise<OpenLot[]> {
    const currentLedger = await this.client.getCurrentLedger();
    const startLedger = Math.max(MIN_START_LEDGER, currentLedger - DEFAULT_HISTORY_WINDOW);
    const head: LedgerHead = {
      ledger: currentLedger,
      closeTime: Math.floor(Date.now() / 1000),
    };

    const events = await this.fetchEvents(startLedger, ["claim_rewards"]);
    const lots: OpenLot[] = [];

    for (const ev of events) {
      const data = decodeMapEvent(ev.value);
      if (!data) continue;

      const recipient =
        readAddress(data, "staker") ??
        readAddress(data, "recipient") ??
        readAddress(data, "claimer") ??
        readAddress(data, "user");
      if (recipient && recipient !== address) continue;

      const rewardToken =
        readAddress(data, "reward_token") ?? readAddress(data, "token");
      if (rewardToken && rewardToken !== token) continue;
      if (!recipient && !rewardToken) continue;

      const amount =
        readI128(data, "amount") ?? readI128(data, "rewards");
      if (!amount || amount <= 0n) continue;

      lots.push({
        acquiredAt: new Date(eventDate(ev, head)),
        amount,
        costStroops: 0n,
        source: "staking-reward",
      });
    }

    return lots;
  }

  /**
   * Fetch contract events for the given topics through the shared EventCursor.
   *
   * The cursor encodes topics as base64 XDR ScVals and keeps the ledger cursor
   * anchored to the chain head — hand-rolling either here is what produced the
   * raw-string filter bug this module was audited for.
   */
  private async fetchEvents(startLedger: number, topics: string[]): Promise<RawEvent[]> {
    const cursor = new EventCursor(this.client.server);
    const events = await cursor.scan({
      topics,
      fromLedger: startLedger,
      limit: MAX_HISTORY_EVENTS,
    });

    return events as unknown as RawEvent[];
  }
}

// ---------------------------------------------------------------------------
// Internal types & helpers
// ---------------------------------------------------------------------------

interface RawEvent {
  value: unknown;
  /** Topic entries are XDR ScVals (or base64 XDR on raw responses). */
  topic?: unknown[];
  txHash?: string;
  ledgerClosedAt?: string | number;
  ledger?: number;
}

/** Internal open lot: amounts and costs stay in stroop-denominated bigints. */
interface OpenLot {
  acquiredAt: Date;
  amount: bigint;
  costStroops: bigint;
  source: TaxLotSource;
}

/**
 * Consume `quantity` from open lots oldest-first (FIFO) or newest-first
 * (LIFO), partially consuming a lot when the disposal spans it. Returns the
 * matched cost basis in stroops of the opposing leg.
 */
function consumeLots(
  lots: OpenLot[],
  quantity: bigint,
  method: CostBasisMethod,
): bigint {
  let remaining = quantity;
  let matchedCost = 0n;

  while (remaining > 0n && lots.length > 0) {
    const index = method === "fifo" ? 0 : lots.length - 1;
    const lot = lots[index];
    if (lot.amount <= 0n) {
      lots.splice(index, 1);
      continue;
    }

    const take = remaining > lot.amount ? lot.amount : remaining;
    const costTake = (lot.costStroops * take) / lot.amount;

    lot.costStroops -= costTake;
    lot.amount -= take;
    matchedCost += costTake;
    remaining -= take;

    if (lot.amount === 0n) {
      lots.splice(index, 1);
    }
  }

  return matchedCost;
}

/** Convert a stroop-denominated bigint to a human-unit number. */
function stroopsToHumanNumber(stroops: bigint): number {
  return Number(stroops) / 10 ** TOKEN_DECIMALS;
}

/**
 * Resolve an event's close time as an ISO string. Prefers the on-chain
 * `ledgerClosedAt`; when absent, approximates it from the event's ledger
 * sequence via the shared {@link ledgerToApproxTime} helper.
 */
function eventDate(ev: RawEvent, head: LedgerHead): string {
  if (ev.ledgerClosedAt != null) {
    return new Date(ev.ledgerClosedAt).toISOString();
  }
  if (typeof ev.ledger === "number") {
    return new Date(ledgerToApproxTime(ev.ledger, head) * 1000).toISOString();
  }
  return new Date(0).toISOString();
}

function decodeMapEvent(value: unknown): Map<string, unknown> | null {
  if (!value || typeof value !== "object") return null;
  const valObj = value as Record<string, unknown>;
  const entries: unknown[] =
    typeof valObj.map === "function" ? (valObj.map as () => unknown[])() : (valObj._value as unknown[]);
  if (!Array.isArray(entries)) return null;

  const map = new Map<string, unknown>();
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const entryObj = entry as { key: unknown; val: unknown };
    const k = entryObj.key as Record<string, () => { toString(): string }>;
    let key: string | undefined;
    try {
      key = k.sym?.().toString() ?? k.str?.().toString();
    } catch { /* skip */ }
    if (key) map.set(key, entryObj.val);
  }
  return map;
}

function readAddress(map: Map<string, unknown>, key: string): string | undefined {
  const val = map.get(key);
  if (!val || typeof val !== "object") return undefined;
  const valObj = val as Record<string, unknown>;
  try {
    if (typeof valObj.address === "function") return (valObj.address as () => { toString(): string })().toString();
    if (typeof valObj._value?.toString === "function") return (valObj._value as { toString(): string }).toString();
  } catch { /* skip */ }
  return undefined;
}

function readI128(map: Map<string, unknown>, key: string): bigint | undefined {
  const val = map.get(key);
  if (!val || typeof val !== "object") return undefined;
  const valObj = val as Record<string, unknown>;
  try {
    if (typeof valObj.i128 === "function") {
      const parts = (valObj.i128 as () => { hi(): { toString(): string }; lo(): { toString(): string } })();
      return (BigInt(parts.hi().toString()) << 64n) + BigInt(parts.lo().toString());
    }
  } catch { /* skip */ }
  return undefined;
}

function readU32(map: Map<string, unknown>, key: string): number | undefined {
  const val = map.get(key);
  if (!val || typeof val !== "object") return undefined;
  const valObj = val as Record<string, unknown>;
  try {
    if (typeof valObj.u32 === "function") return (valObj.u32 as () => number)();
  } catch { /* skip */ }
  return undefined;
}

function parseAmountToStroops(amountStr: string, decimals = 7): bigint {
  if (!amountStr || amountStr === "0" || amountStr === "0.0000000") return 0n;
  const parts = amountStr.split(".");
  const whole = BigInt(parts[0] || "0");
  const fracStr = (parts[1] || "").padEnd(decimals, "0").slice(0, decimals);
  const frac = BigInt(fracStr);
  const factor = 10n ** BigInt(decimals);
  return whole >= 0n ? whole * factor + frac : whole * factor - frac;
}

function formatDate(date: Date, timezone: string): string {
  try {
    return date.toLocaleString("en-US", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
  } catch {
    return date.toISOString();
  }
}

function escapeCSV(value: string): string {
  if (value.includes(",") || value.includes('"') || value.includes("\n")) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

function toCSV(rows: TaxReportRow[]): string {
  const lines: string[] = [CSV_HEADERS.join(",")];
  for (const row of rows) {
    lines.push(
      [
        row.date,
        row.type,
        row.tokenIn,
        row.amountIn,
        row.tokenOut,
        row.amountOut,
        row.fee,
        row.usdValue,
        row.txHash,
      ]
        .map(escapeCSV)
        .join(","),
    );
  }
  return lines.join("\n");
}
