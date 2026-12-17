import { xdr, Address, rpc } from "@stellar/stellar-sdk";
import {
  CoralSwapEvent,
  ContractEvent,
  SwapEvent,
  LiquidityEvent,
  FlashLoanContractEvent,
  MintEvent,
  BurnEvent,
  SyncEvent,
  FeeUpdateEvent,
} from "@/types/events";
import { ValidationError } from "@/errors";
import { decodeI128 } from "./numeric";

/** Response type that may include hash/id for transaction identifier. */
type TxWithOptionalHash = rpc.Api.GetSuccessfulTransactionResponse & {
  hash?: string;
  id?: string;
};

// ---------------------------------------------------------------------------
// Known event topic symbols emitted by CoralSwap Pair contracts
// ---------------------------------------------------------------------------

/** Recognised event topic identifiers. */
export const EVENT_TOPICS = {
  SWAP: "swap",
  ADD_LIQUIDITY: "add_liquidity",
  REMOVE_LIQUIDITY: "remove_liquidity",
  FLASH_LOAN: "flash_loan",
  MINT: "mint",
  BURN: "burn",
  SYNC: "sync",
  FEE_UPDATE: "fee_update",
} as const;

const KNOWN_TOPICS = new Set<string>(Object.values(EVENT_TOPICS));

// ---------------------------------------------------------------------------
// ScVal decoding helpers (safe-guarded against invalid XDR)
// ---------------------------------------------------------------------------

/**
 * Decode an ScVal i128 to a bigint.
 */
function decodeI128(val: xdr.ScVal): bigint {
  const parts = val.i128();
  return (toBigInt(parts.hi()) << 64n) + toBigInt(parts.lo());
}

/** Coerce an XDR Hyper word (object or bigint) to a bigint. */
function toBigInt(word: unknown): bigint {
  const w = word as { toBigInt?: () => bigint; toString?: () => string } | bigint | undefined;
  if (typeof w === "bigint") return w;
  if (w && typeof w.toBigInt === "function") return w.toBigInt();
  return BigInt(String(w));
}

/**
 * Decode an ScVal u32 to a number.
 * Throws ValidationError on type mismatch rather than fabricating a zero fallback.
 */
function decodeU32(val: xdr.ScVal): number {
  if (val.type !== "scvU32") {
    throw new ValidationError(`Expected u32 ScVal, got ${val.type}`);
  }
  return val.u32;
}

/**
 * Decode an ScVal address to a string.
 * Throws ValidationError on invalid address ScVal.
 */
function decodeAddress(val: xdr.ScVal): string {
  try {
    return Address.fromScVal(val).toString();
  } catch (err) {
    throw new ValidationError(
      `Invalid address ScVal: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Decode an ScVal symbol or string to a JS string.
 * Throws ValidationError on type mismatch rather than fabricating an empty string.
 */
function decodeString(val: xdr.ScVal): string {
  if (val.type === "scvSymbol") return val.sym.toString();
  if (val.type === "scvString") return val.str.toString();
  throw new ValidationError(`Expected symbol or string ScVal, got ${val.type}`);
}

/**
 * Safely extract a value from an ScMap by key name.
 */
function getMapValue(
  map: xdr.ScMapEntry[],
  key: string,
): xdr.ScVal | undefined {
  for (const entry of map) {
    const k = entry.key;
    let keyStr: string | undefined;
    if (k.type === "scvSymbol") keyStr = k.sym.toString();
    else if (k.type === "scvString") keyStr = k.str.toString();
    if (keyStr === key) return entry.val;
  }
  return undefined;
}

/**
 * Require a value from an ScMap by key, throwing if absent.
 */
function requireMapValue(map: xdr.ScMapEntry[], key: string): xdr.ScVal {
  const val = getMapValue(map, key);
  if (!val) {
    throw new ValidationError(`Missing required event field: ${key}`);
  }
  return val;
}

/**
 * Extract the contract ID from an xdr.DiagnosticEvent.
 * Returns an empty string if unavailable.
 */
function extractContractId(evt: xdr.DiagnosticEvent): string {
  try {
    const contractId = evt.event.contractId;
    if (contractId) {
      const rawBytes =
        'value' in contractId && contractId.value instanceof Uint8Array
          ? contractId.value
          : (contractId as unknown as Uint8Array);
      return Address.contract(rawBytes).toString();
    }
  } catch {
    // contractId may be absent for system events
  }
  return "";
}

/**
 * Extract the topic ScVal array from a DiagnosticEvent.
 */
function extractTopics(evt: xdr.DiagnosticEvent): xdr.ScVal[] {
  const body = evt.event.body;
  if (body.type !== "v0") return [];
  return body.v0.topics;
}

/**
 * Extract the data ScVal from a DiagnosticEvent.
 */
function extractData(evt: xdr.DiagnosticEvent): xdr.ScVal {
  const body = evt.event.body;
  if (body.type !== "v0") {
    throw new ValidationError("Unsupported event body version");
  }
  return body.v0.data;
}

// ---------------------------------------------------------------------------
// EventParser
// ---------------------------------------------------------------------------

/**
 * Utility for parsing Soroban contract events emitted by CoralSwap Pair
 * contracts into typed {@link CoralSwapEvent} objects.
 *
 * Supports two primary entry points:
 * - {@link parse} — accepts an array of `xdr.DiagnosticEvent` (from
 *   transaction simulation or result meta).
 * - {@link fromTransaction} — extracts and parses events directly from a
 *   successful Soroban transaction response.
 *
 * Events with unrecognised topics or from non-CoralSwap contracts are
 * silently skipped. Use {@link parseStrict} to throw on any parse failure.
 *
 * @example
 * ```ts
 * import { EventParser } from '@coralswap/sdk';
 *
 * const parser = new EventParser();
 *
 * // From a successful transaction response
 * const events = parser.fromTransaction(txResponse);
 *
 * // From raw DiagnosticEvent array
 * const parsed = parser.parse(diagnosticEvents);
 * ```
 */
export class EventParser {
  private readonly contractIds: Set<string>;

  /**
   * @param contractIds - Optional set of CoralSwap contract addresses. When
   *   provided, only events from these contracts are parsed; all others are
   *   ignored. Pass an empty array to parse events from any contract.
   */
  constructor(contractIds: string[] = []) {
    this.contractIds = new Set(contractIds);
  }

  /**
   * Parse an array of `xdr.DiagnosticEvent`, skipping unrecognised entries.
   *
   * @param events - Diagnostic events from transaction result meta.
   * @param txHash - Transaction hash to attach to parsed events.
   * @param ledger - Ledger sequence number.
   * @param timestamp - Unix timestamp (seconds since epoch) when the ledger closed.
   * @returns Array of typed CoralSwapEvent (only successfully parsed events).
   */
  parse(
    events: xdr.DiagnosticEvent[],
    txHash = "",
    ledger = 0,
    timestamp = 0,
  ): CoralSwapEvent[] {
    const parsed: CoralSwapEvent[] = [];
    for (const evt of events) {
      try {
        const result = this.decodeSingle(evt, txHash, ledger, timestamp);
        if (result) parsed.push(result);
      } catch {
        // Skip malformed events in lenient mode
      }
    }
    return parsed;
  }

  /**
   * Parse events, throwing on any decode failure.
   *
   * @param events - Diagnostic events from transaction result meta.
   * @param txHash - Transaction hash to attach to parsed events.
   * @param ledger - Ledger sequence number.
   * @param timestamp - Unix timestamp (seconds since epoch) when the ledger closed.
   * @returns Array of typed CoralSwapEvent.
   * @throws {ValidationError} If any recognised event cannot be decoded.
   */
  parseStrict(
    events: xdr.DiagnosticEvent[],
    txHash = "",
    ledger = 0,
    timestamp = 0,
  ): CoralSwapEvent[] {
    const parsed: CoralSwapEvent[] = [];
    for (const evt of events) {
      const result = this.decodeSingle(evt, txHash, ledger, timestamp);
      if (result) parsed.push(result);
    }
    return parsed;
  }

  /**
   * Extract and parse events from a successful Soroban transaction response.
   *
   * @param response - A successful transaction response from Soroban RPC.
   * @returns Array of typed CoralSwapEvent.
   */
  fromTransaction(
    response: rpc.Api.GetSuccessfulTransactionResponse,
  ): CoralSwapEvent[] {
    const meta = response.resultMetaXdr;
    if (meta.type !== "v3") return [];
    const diagnosticEvents = meta.v3.sorobanMeta?.diagnosticEvents ?? [];
    const tx = response as TxWithOptionalHash;
    const txHash = tx.hash ?? tx.id ?? '';

    const ledger = response.ledger ?? 0;
    const timestamp = response.createdAt ?? 0;
    return this.parse(diagnosticEvents, txHash, ledger, timestamp);
  }

  /**
   * Decode a single Soroban `getEvents` response entry into a typed
   * {@link CoralSwapEvent}.
   *
   * Unlike {@link parse}/{@link fromTransaction}, which operate on
   * `xdr.DiagnosticEvent`s from transaction result meta, this consumes the
   * `rpc.Api.EventResponse` shape returned by live event streaming (see
   * {@link EventCursor}). It applies the same contract-filter and
   * topic-dispatch rules, so streamed events are typed identically to
   * transaction-parsed ones.
   *
   * @param event - A single event entry from `server.getEvents`.
   * @returns The typed event, or `null` when it is not a recognised CoralSwap
   *   event, is filtered out, or did not run in a successful contract call.
   */
  fromEventResponse(event: rpc.Api.EventResponse): CoralSwapEvent | null {
    if (event.inSuccessfulContractCall === false) return null;

    const contractId = event.contractId ? event.contractId.toString() : "";
    const topics = event.topic ?? [];
    const data = event.value;
    if (!data) return null;

    const closedAtMs = event.ledgerClosedAt ? Date.parse(event.ledgerClosedAt) : NaN;
    const timestamp = Number.isNaN(closedAtMs) ? 0 : Math.floor(closedAtMs / 1000);

    try {
      return this.decodeParts(
        contractId,
        topics,
        data,
        event.txHash ?? "",
        event.ledger ?? 0,
        timestamp,
      );
    } catch {
      return null;
    }
  }

  // -------------------------------------------------------------------------
  // Internal decode logic
  // -------------------------------------------------------------------------

  /**
   * Decode a single DiagnosticEvent. Returns null when the event is not a
   * recognised CoralSwap event (unknown topic or filtered contract).
   */
  private decodeSingle(
    evt: xdr.DiagnosticEvent,
    txHash: string,
    ledger: number,
    timestamp: number,
  ): CoralSwapEvent | null {
    // Only process contract-type events that ran in a successful call
    if (!evt.inSuccessfulContractCall) return null;

    const contractId = extractContractId(evt);

    let topics: xdr.ScVal[];
    let data: xdr.ScVal;
    try {
      topics = extractTopics(evt);
      data = extractData(evt);
    } catch {
      return null;
    }

    return this.decodeParts(contractId, topics, data, txHash, ledger, timestamp);
  }

  /**
   * Decode an already-extracted `(contractId, topics, data)` triple into a
   * typed {@link CoralSwapEvent}.
   *
   * This is the shared core used by both {@link decodeSingle} (diagnostic
   * events) and {@link fromEventResponse} (Soroban `getEvents` responses), so
   * live-event streaming and transaction-result parsing apply identical
   * contract-filtering and topic-dispatch rules.
   *
   * @returns The typed event, or `null` when the contract is filtered out or
   *   the topic is not a recognised CoralSwap event.
   */
  private decodeParts(
    contractId: string,
    topics: xdr.ScVal[],
    data: xdr.ScVal,
    txHash: string,
    ledger: number,
    timestamp: number,
  ): CoralSwapEvent | null {
    // If contract filter is configured, skip non-matching contracts
    if (this.contractIds.size > 0 && !this.contractIds.has(contractId)) {
      return null;
    }

    if (topics.length === 0) return null;

    let topicName: string;
    try {
      topicName = decodeString(topics[0]);
    } catch {
      return null;
    }
    if (!KNOWN_TOPICS.has(topicName)) return null;

    const base: Omit<ContractEvent, "type"> = {
      contractId,
      ledger,
      timestamp,
      txHash,
      decodeStatus: "complete",
    };

    return decodeContractEventPayload(topicName, data, base);
  }
}

// ---------------------------------------------------------------------------
// Shared payload decoding + RPC event parsing
// ---------------------------------------------------------------------------

/**
 * Decode the `ScVal` data payload of a recognised CoralSwap contract event
 * into its typed form.
 *
 * Shared by {@link EventParser} (XDR diagnostic events from transaction meta)
 * and {@link parseRpcContractEvent} (events returned by `getEvents`), so the
 * two entry points can never drift apart in how they decode a swap or
 * liquidity payload.
 *
 * @returns The typed event, or null when the topic is not recognised.
 * @throws {ValidationError} When a recognised payload is missing a field.
 */
export function decodeContractEventPayload(
  topicName: string,
  data: xdr.ScVal,
  base: Omit<ContractEvent, "type">,
): CoralSwapEvent | null {
  switch (topicName) {
    case EVENT_TOPICS.SWAP: {
      const map = requireMap(data);
      return {
        ...base,
        type: "swap",
        sender: decodeAddress(requireMapValue(map, "sender")),
        tokenIn: decodeAddress(requireMapValue(map, "token_in")),
        tokenOut: decodeAddress(requireMapValue(map, "token_out")),
        amountIn: decodeI128(requireMapValue(map, "amount_in")),
        amountOut: decodeI128(requireMapValue(map, "amount_out")),
        feeBps: decodeU32(requireMapValue(map, "fee_bps")),
      } satisfies SwapEvent;
    }
    case EVENT_TOPICS.ADD_LIQUIDITY:
    case EVENT_TOPICS.REMOVE_LIQUIDITY: {
      const map = requireMap(data);
      return {
        ...base,
        type: topicName,
        provider: decodeAddress(requireMapValue(map, "provider")),
        tokenA: decodeAddress(requireMapValue(map, "token_a")),
        tokenB: decodeAddress(requireMapValue(map, "token_b")),
        amountA: decodeI128(requireMapValue(map, "amount_a")),
        amountB: decodeI128(requireMapValue(map, "amount_b")),
        liquidity: decodeI128(requireMapValue(map, "liquidity")),
      } satisfies LiquidityEvent;
    }
    case EVENT_TOPICS.FLASH_LOAN: {
      const map = requireMap(data);
      return {
        ...base,
        type: "flash_loan",
        borrower: decodeAddress(requireMapValue(map, "borrower")),
        token: decodeAddress(requireMapValue(map, "token")),
        amount: decodeI128(requireMapValue(map, "amount")),
        fee: decodeI128(requireMapValue(map, "fee")),
      } satisfies FlashLoanContractEvent;
    }
    case EVENT_TOPICS.MINT: {
      const map = requireMap(data);
      return {
        ...base,
        type: "mint",
        sender: decodeAddress(requireMapValue(map, "sender")),
        amountA: decodeI128(requireMapValue(map, "amount_a")),
        amountB: decodeI128(requireMapValue(map, "amount_b")),
        liquidity: decodeI128(requireMapValue(map, "liquidity")),
      } satisfies MintEvent;
    }
    case EVENT_TOPICS.BURN: {
      const map = requireMap(data);
      return {
        ...base,
        type: "burn",
        sender: decodeAddress(requireMapValue(map, "sender")),
        amountA: decodeI128(requireMapValue(map, "amount_a")),
        amountB: decodeI128(requireMapValue(map, "amount_b")),
        liquidity: decodeI128(requireMapValue(map, "liquidity")),
        to: decodeAddress(requireMapValue(map, "to")),
      } satisfies BurnEvent;
    }
    case EVENT_TOPICS.SYNC: {
      const map = requireMap(data);
      return {
        ...base,
        type: "sync",
        reserve0: decodeI128(requireMapValue(map, "reserve0")),
        reserve1: decodeI128(requireMapValue(map, "reserve1")),
      } satisfies SyncEvent;
    }
    case EVENT_TOPICS.FEE_UPDATE: {
      const map = requireMap(data);
      return {
        ...base,
        type: "fee_update",
        previousFeeBps: decodeU32(requireMapValue(map, "previous_fee_bps")),
        newFeeBps: decodeU32(requireMapValue(map, "new_fee_bps")),
        volatility: decodeI128(requireMapValue(map, "volatility")),
      } satisfies FeeUpdateEvent;
    }
    default:
      return null;
  private parseSwap(
    data: xdr.ScVal,
    base: Omit<ContractEvent, "type">,
  ): SwapEvent {
    const map = data.type === "scvMap" ? data.map : undefined;
    if (!map) throw new ValidationError("Swap event data is not an ScMap");

    return {
      ...base,
      type: "swap",
      sender: decodeAddress(requireMapValue(map, "sender")),
      tokenIn: decodeAddress(requireMapValue(map, "token_in")),
      tokenOut: decodeAddress(requireMapValue(map, "token_out")),
      amountIn: decodeI128(requireMapValue(map, "amount_in")),
      amountOut: decodeI128(requireMapValue(map, "amount_out")),
      feeBps: decodeU32(requireMapValue(map, "fee_bps")),
    };
  }
}

/** Require an ScMap payload, throwing a descriptive error otherwise. */
function requireMap(data: xdr.ScVal): xdr.ScMapEntry[] {
  const map = data.map();
  if (!map) throw new ValidationError("Event data is not an ScMap");
  return map;
}

/**
 * Loose shape of one entry from a decoded `getEvents` response.
 *
 * Fields are optional and loosely typed because tests and older RPC builds
 * may omit them; parsing simply skips such events.
 */
export interface RawRpcContractEvent {
  /** Topic segments — decoded `xdr.ScVal`s, or base64 XDR strings. */
  topic?: unknown[];
  /** Event payload — decoded `xdr.ScVal`, or base64 XDR string. */
  value?: unknown;
  /** Emitting contract — `Contract` instance or address string. */
  contractId?: unknown;
  ledger?: number;
  ledgerClosedAt?: string;
  txHash?: string;
}

/**
 * Parse a single `getEvents` response entry into a typed
 * {@link CoralSwapEvent}.
 *
 * Understands both representations of an RPC event entry: the decoded form
 * returned by `SorobanRpc.Server.getEvents()` (topics and value already
 * parsed into `xdr.ScVal`) and the raw form (base64 XDR strings).
 *
 * Returns null for unrecognised or malformed events instead of throwing, so
 * history exports degrade gracefully.
 *
 * @example
 * ```ts
 * const cursor = new EventCursor({ server, startLedger, topics: ['swap'] });
 * const swaps = (await cursor.fetchAll())
 *   .map(parseRpcContractEvent)
 *   .filter((e): e is SwapEvent => e?.type === 'swap');
 * ```
 */
export function parseRpcContractEvent(
  raw: RawRpcContractEvent,
): CoralSwapEvent | null {
  const topicName = extractRpcTopicName(raw.topic?.[0]);
  if (!topicName || !KNOWN_TOPICS.has(topicName)) return null;

  const data = extractRpcEventValue(raw.value);
  if (!data) return null;

  let contractId = "";
  try {
    contractId = raw.contractId === undefined || raw.contractId === null
      ? ""
      : String(raw.contractId);
  } catch {
    contractId = "";
  }

  const ledger = typeof raw.ledger === "number" ? raw.ledger : 0;
  const timestamp = raw.ledgerClosedAt
    ? Math.floor(new Date(raw.ledgerClosedAt).getTime() / 1000)
    : ledger;

  try {
    return decodeContractEventPayload(topicName, data, {
      contractId,
      ledger,
      timestamp,
      txHash: raw.txHash ?? "",
    });
  } catch {
    return null;
  private parseLiquidity(
    data: xdr.ScVal,
    base: Omit<ContractEvent, "type">,
    type: "add_liquidity" | "remove_liquidity",
  ): LiquidityEvent {
    const map = data.type === "scvMap" ? data.map : undefined;
    if (!map) throw new ValidationError("Liquidity event data is not an ScMap");

    return {
      ...base,
      type,
      provider: decodeAddress(requireMapValue(map, "provider")),
      tokenA: decodeAddress(requireMapValue(map, "token_a")),
      tokenB: decodeAddress(requireMapValue(map, "token_b")),
      amountA: decodeI128(requireMapValue(map, "amount_a")),
      amountB: decodeI128(requireMapValue(map, "amount_b")),
      liquidity: decodeI128(requireMapValue(map, "liquidity")),
    };
  }

  private parseFlashLoan(
    data: xdr.ScVal,
    base: Omit<ContractEvent, "type">,
  ): FlashLoanContractEvent {
    const map = data.type === "scvMap" ? data.map : undefined;
    if (!map) throw new ValidationError("FlashLoan event data is not an ScMap");

    return {
      ...base,
      type: "flash_loan",
      borrower: decodeAddress(requireMapValue(map, "borrower")),
      token: decodeAddress(requireMapValue(map, "token")),
      amount: decodeI128(requireMapValue(map, "amount")),
      fee: decodeI128(requireMapValue(map, "fee")),
    };
  }

  private parseMint(
    data: xdr.ScVal,
    base: Omit<ContractEvent, "type">,
  ): MintEvent {
    const map = data.type === "scvMap" ? data.map : undefined;
    if (!map) throw new ValidationError("Mint event data is not an ScMap");

    return {
      ...base,
      type: "mint",
      sender: decodeAddress(requireMapValue(map, "sender")),
      amountA: decodeI128(requireMapValue(map, "amount_a")),
      amountB: decodeI128(requireMapValue(map, "amount_b")),
      liquidity: decodeI128(requireMapValue(map, "liquidity")),
    };
  }
}

/** Extract the CoralSwap event name from an RPC topic segment. */
function extractRpcTopicName(segment: unknown): string | null {
  if (segment === null || segment === undefined) return null;

  if (typeof segment === "string") {
    // Raw RPC responses carry base64 XDR topic segments; decode when possible.
    try {
      const scv = xdr.ScVal.fromXDR(segment, "base64");
      const name = decodeString(scv);
      if (name) return name;
    } catch {
      // Fall through and treat the string as a literal topic name.
    }
    return segment;
  }

  // Decoded responses carry xdr.ScVal topics.
  const scv = segment as xdr.ScVal;
  try {
    return decodeString(scv) || null;
  } catch {
    return null;
  private parseBurn(
    data: xdr.ScVal,
    base: Omit<ContractEvent, "type">,
  ): BurnEvent {
    const map = data.type === "scvMap" ? data.map : undefined;
    if (!map) throw new ValidationError("Burn event data is not an ScMap");

    return {
      ...base,
      type: "burn",
      sender: decodeAddress(requireMapValue(map, "sender")),
      amountA: decodeI128(requireMapValue(map, "amount_a")),
      amountB: decodeI128(requireMapValue(map, "amount_b")),
      liquidity: decodeI128(requireMapValue(map, "liquidity")),
      to: decodeAddress(requireMapValue(map, "to")),
    };
  }

  private parseSync(
    data: xdr.ScVal,
    base: Omit<ContractEvent, "type">,
  ): SyncEvent {
    const map = data.type === "scvMap" ? data.map : undefined;
    if (!map) throw new ValidationError("Sync event data is not an ScMap");

    return {
      ...base,
      type: "sync",
      reserve0: decodeI128(requireMapValue(map, "reserve0")),
      reserve1: decodeI128(requireMapValue(map, "reserve1")),
    };
  }
}

/** Extract the ScVal payload of an RPC event entry. */
function extractRpcEventValue(value: unknown): xdr.ScVal | null {
  if (!value) return null;

  if (typeof value === "string") {
    try {
      return xdr.ScVal.fromXDR(value, "base64");
    } catch {
      return null;
    }
  private parseFeeUpdate(
    data: xdr.ScVal,
    base: Omit<ContractEvent, "type">,
  ): FeeUpdateEvent {
    const map = data.type === "scvMap" ? data.map : undefined;
    if (!map) throw new ValidationError("FeeUpdate event data is not an ScMap");

    return {
      ...base,
      type: "fee_update",
      previousFeeBps: decodeU32(requireMapValue(map, "previous_fee_bps")),
      newFeeBps: decodeU32(requireMapValue(map, "new_fee_bps")),
      volatility: decodeI128(requireMapValue(map, "volatility")),
    };
  }

  // Decoded xdr.ScVal: any object exposing ScVal accessors qualifies.
  const scv = value as xdr.ScVal;
  return typeof scv.map === "function" ? scv : null;
}


// ---------------------------------------------------------------------------
// decodeEvents utility
// ---------------------------------------------------------------------------

export interface DecodeEventsOptions {
  contractId?: string;
  strict?: boolean;
}

/**
 * Decode Pair contract events from a successful Soroban transaction response.
 *
 * This utility extracts and parses Swap, Mint, Burn, and Sync events (among
 * others) from the transaction result meta XDR into strongly-typed objects.
 *
 * @param response - A successful transaction response from Soroban RPC.
 * @param options - Optional configuration for filtering and parsing behavior.
 * @param options.contractId - If provided, only events from this contract are decoded.
 * @param options.strict - If true, throws on malformed event data. Defaults to false.
 * @returns Array of typed CoralSwapEvent objects.
 *
 * @example
 * ```ts
 * import { decodeEvents } from '@coralswap/sdk';
 *
 * const events = decodeEvents(txResponse);
 * for (const event of events) {
 *   if (event.type === 'swap') {
 *     console.log(`Swapped ${event.amountIn} for ${event.amountOut}`);
 *   }
 * }
 * ```
 *
 * @example
 * ```ts
 * // Filter events from a specific pair contract
 * const pairEvents = decodeEvents(txResponse, {
 *   contractId: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
 * });
 * ```
 */
export function decodeEvents(
  response: rpc.Api.GetSuccessfulTransactionResponse,
  options: DecodeEventsOptions = {},
): CoralSwapEvent[] {
  const contractIds = options.contractId ? [options.contractId] : [];
  const parser = new EventParser(contractIds);

  const meta = response.resultMetaXdr;
  if (meta.type !== "v3") return [];
  const diagnosticEvents = meta.v3.sorobanMeta?.diagnosticEvents ?? [];
  const tx = response as TxWithOptionalHash;
  const txHash = tx.hash ?? tx.id ?? "";
  const ledger = response.ledger ?? 0;
  const timestamp = response.createdAt ?? 0;

  if (options.strict) {
    return parser.parseStrict(diagnosticEvents, txHash, ledger, timestamp);
  }
  return parser.parse(diagnosticEvents, txHash, ledger, timestamp);
}

/**
 * Decode Pair contract events from raw XDR diagnostic events.
 *
 * Use this when you have direct access to the DiagnosticEvent array from
 * transaction simulation or result meta, rather than the full transaction
 * response.
 *
 * @param events - Array of xdr.DiagnosticEvent from transaction result meta.
 * @param options - Optional configuration for filtering and parsing behavior.
 * @param options.contractId - If provided, only events from this contract are decoded.
 * @param options.strict - If true, throws on malformed event data. Defaults to false.
 * @param txHash - Transaction hash to attach to parsed events.
 * @param ledger - Ledger sequence number.
 * @param timestamp - Unix timestamp (seconds since epoch) when the ledger closed.
 * @returns Array of typed CoralSwapEvent objects.
 *
 * @example
 * ```ts
 * import { decodeEventsFromXdr } from '@coralswap/sdk';
 *
 * const meta = txResponse.resultMetaXdr;
 * if (meta.type === 'v3') {
 *   const diagnosticEvents = meta.v3.sorobanMeta?.diagnosticEvents ?? [];
 *   const events = decodeEventsFromXdr(diagnosticEvents);
 * }
 * ```
 */
export function decodeEventsFromXdr(
  events: xdr.DiagnosticEvent[],
  options: DecodeEventsOptions = {},
  txHash = "",
  ledger = 0,
  timestamp = 0,
): CoralSwapEvent[] {
  const contractIds = options.contractId ? [options.contractId] : [];
  const parser = new EventParser(contractIds);

  if (options.strict) {
    return parser.parseStrict(events, txHash, ledger, timestamp);
  }
  return parser.parse(events, txHash, ledger, timestamp);
}
