import { xdr, Address, SorobanRpc } from "@stellar/stellar-sdk";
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

/** Response type that may include hash/id for transaction identifier. */
type TxWithOptionalHash = SorobanRpc.Api.GetSuccessfulTransactionResponse & {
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
 */
function decodeU32(val: xdr.ScVal): number {
  return val.u32();
}

/**
 * Decode an ScVal address to a string.
 */
function decodeAddress(val: xdr.ScVal): string {
  return Address.fromScVal(val).toString();
}

/**
 * Decode an ScVal symbol or string to a JS string.
 */
function decodeString(val: xdr.ScVal): string {
  const tag = val.switch().name;
  if (tag === "scvSymbol") return val.sym().toString();
  if (tag === "scvString") return val.str().toString();
  return val.value()?.toString() ?? "";
}

/**
 * Safely extract a value from an ScMap by key name.
 */
function getMapValue(
  map: xdr.ScMapEntry[],
  key: string,
): xdr.ScVal | undefined {
  for (const entry of map) {
    const k = entry.key();
    const tag = k.switch().name;
    let keyStr: string | undefined;
    if (tag === "scvSymbol") keyStr = k.sym().toString();
    else if (tag === "scvString") keyStr = k.str().toString();
    if (keyStr === key) return entry.val();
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
    const ce = evt.event();
    if (ce.contractId()) {
      return Address.contract(ce.contractId()!).toString();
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
  const ce = evt.event();
  const body = ce.body();
  return body.v0().topics();
}

/**
 * Extract the data ScVal from a DiagnosticEvent.
 */
function extractData(evt: xdr.DiagnosticEvent): xdr.ScVal {
  const ce = evt.event();
  const body = ce.body();
  return body.v0().data();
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
   * @returns Array of typed CoralSwapEvent (only successfully parsed events).
   */
  parse(
    events: xdr.DiagnosticEvent[],
    txHash = "",
    ledger = 0,
  ): CoralSwapEvent[] {
    const parsed: CoralSwapEvent[] = [];
    for (const evt of events) {
      try {
        const result = this.decodeSingle(evt, txHash, ledger);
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
   * @returns Array of typed CoralSwapEvent.
   * @throws {ValidationError} If any recognised event cannot be decoded.
   */
  parseStrict(
    events: xdr.DiagnosticEvent[],
    txHash = "",
    ledger = 0,
  ): CoralSwapEvent[] {
    const parsed: CoralSwapEvent[] = [];
    for (const evt of events) {
      const result = this.decodeSingle(evt, txHash, ledger);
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
    response: SorobanRpc.Api.GetSuccessfulTransactionResponse,
  ): CoralSwapEvent[] {
    const meta = response.resultMetaXdr;
    const v3 = meta.v3();
    const diagnosticEvents = v3.sorobanMeta()?.diagnosticEvents() ?? [];
    const tx = response as TxWithOptionalHash;
    const txHash = tx.hash ?? tx.id ?? '';

    const ledger = response.ledger ?? 0;
    return this.parse(diagnosticEvents, txHash, ledger);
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
  ): CoralSwapEvent | null {
    // Only process contract-type events that ran in a successful call
    if (!evt.inSuccessfulContractCall()) return null;

    const contractId = extractContractId(evt);

    // If contract filter is configured, skip non-matching contracts
    if (this.contractIds.size > 0 && !this.contractIds.has(contractId)) {
      return null;
    }

    let topics: xdr.ScVal[];
    let data: xdr.ScVal;
    try {
      topics = extractTopics(evt);
      data = extractData(evt);
    } catch {
      return null;
    }

    if (topics.length === 0) return null;

    const topicName = decodeString(topics[0]);
    if (!KNOWN_TOPICS.has(topicName)) return null;

    const base: Omit<ContractEvent, "type"> = {
      contractId,
      ledger,
      timestamp: ledger,
      txHash,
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
  response: SorobanRpc.Api.GetSuccessfulTransactionResponse,
  options: DecodeEventsOptions = {},
): CoralSwapEvent[] {
  const contractIds = options.contractId ? [options.contractId] : [];
  const parser = new EventParser(contractIds);

  const meta = response.resultMetaXdr;
  const v3 = meta.v3();
  const diagnosticEvents = v3.sorobanMeta()?.diagnosticEvents() ?? [];
  const tx = response as TxWithOptionalHash;
  const txHash = tx.hash ?? tx.id ?? "";
  const ledger = response.ledger ?? 0;

  if (options.strict) {
    return parser.parseStrict(diagnosticEvents, txHash, ledger);
  }
  return parser.parse(diagnosticEvents, txHash, ledger);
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
 * @returns Array of typed CoralSwapEvent objects.
 *
 * @example
 * ```ts
 * import { decodeEventsFromXdr } from '@coralswap/sdk';
 *
 * const meta = txResponse.resultMetaXdr.v3();
 * const diagnosticEvents = meta.sorobanMeta()?.diagnosticEvents() ?? [];
 * const events = decodeEventsFromXdr(diagnosticEvents);
 * ```
 */
export function decodeEventsFromXdr(
  events: xdr.DiagnosticEvent[],
  options: DecodeEventsOptions = {},
  txHash = "",
  ledger = 0,
): CoralSwapEvent[] {
  const contractIds = options.contractId ? [options.contractId] : [];
  const parser = new EventParser(contractIds);

  if (options.strict) {
    return parser.parseStrict(events, txHash, ledger);
  }
  return parser.parse(events, txHash, ledger);
}
