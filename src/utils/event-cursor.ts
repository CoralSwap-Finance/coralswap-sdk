import { xdr, SorobanRpc } from "@stellar/stellar-sdk";

/**
 * Shared cursor for iterating Soroban RPC `getEvents` results over a ledger
 * range.
 *
 * Every module that reads on-chain history (swap history, tax exports,
 * treasury revenue, leaderboards) needs the same three things done the same
 * way:
 *
 * 1. **Topic encoding** — the RPC `topics` filter segments must be base64
 *    XDR-encoded `ScVal` values (e.g. the base64 encoding of
 *    `scvSymbol("swap")`), not the bare topic name. Passing a bare string
 *    silently matches nothing on a real network.
 * 2. **Pagination** — a single `getEvents` call returns at most `limit`
 *    events; the full ledger window is only covered by following the
 *    `pagingToken` cursor.
 * 3. **Ledger bounds** — the request only carries a `startLedger`; the upper
 *    bound must be enforced client-side against `event.ledger`.
 *
 * This utility centralises all three so callers cannot reintroduce those bugs.
 *
 * @example
 * ```ts
 * const cursor = new EventCursor({
 *   server: client.server,
 *   startLedger: 400000,
 *   endLedger: 410000,
 *   topics: ['swap'],
 * });
 * const events = await cursor.fetchAll();
 * ```
 */
export class EventCursor {
  private readonly server: SorobanRpc.Server;
  private readonly startLedger: number;
  private readonly endLedger?: number;
  private readonly topics: string[];
  private readonly contractIds: string[];
  private readonly pageSize: number;
  private readonly maxEvents?: number;

  constructor(options: EventCursorOptions) {
    if (!options.server) {
      throw new Error("EventCursor requires a SorobanRpc server instance");
    }
    if (!Number.isInteger(options.startLedger) || options.startLedger < 0) {
      throw new Error(`Invalid startLedger: ${options.startLedger}`);
    }
    if (options.endLedger !== undefined && options.endLedger < options.startLedger) {
      throw new Error(
        `endLedger (${options.endLedger}) must not precede startLedger (${options.startLedger})`,
      );
    }

    this.server = options.server;
    this.startLedger = options.startLedger;
    this.endLedger = options.endLedger;
    this.topics = options.topics ?? [];
    this.contractIds = options.contractIds ?? [];
    this.pageSize = clampPageSize(options.pageSize);
    this.maxEvents = options.maxEvents;
  }

  /**
   * Fetch every event matching the cursor's filters, following RPC pagination
   * until the ledger window is exhausted.
   *
   * Events are returned oldest-first (the order the RPC streams them in).
   * Malformed or empty responses simply end iteration instead of throwing,
   * so callers can treat partial history as "what the network gave us".
   */
  async fetchAll(): Promise<SorobanRpc.Api.EventResponse[]> {
    const collected: SorobanRpc.Api.EventResponse[] = [];
    const seen = new Set<string>();

    let cursor: string | undefined;
    let startLedger: number | undefined = this.startLedger;

    for (;;) {
      const request: SorobanRpc.Server.GetEventsRequest = {
        filters: [
          {
            type: "contract",
            contractIds: this.contractIds,
            topics: buildTopicMatchers(this.topics),
          },
        ],
        limit: this.pageSize,
      };
      if (cursor) request.cursor = cursor;
      else if (startLedger !== undefined) request.startLedger = startLedger;

      const response = await this.server.getEvents(request);

      const page = Array.isArray(response?.events) ? response.events : [];
      if (page.length === 0) break;

      let passedEndLedger = false;
      let addedThisPage = 0;
      for (const event of page) {
        if (this.endLedger !== undefined && event.ledger > this.endLedger) {
          // Events stream oldest-first; anything past the window is the end.
          passedEndLedger = true;
          continue;
        }
        const key = event.pagingToken ?? event.id ?? `${event.ledger}:${event.txHash}`;
        if (seen.has(key)) continue;
        seen.add(key);
        collected.push(event);
        addedThisPage += 1;
        if (this.maxEvents !== undefined && collected.length >= this.maxEvents) {
          return collected;
        }
      }

      // A full page that contributed nothing new means the server is replaying
      // the same page for our cursor — stop instead of looping forever.
      if (addedThisPage === 0) break;

      if (passedEndLedger || page.length < this.pageSize) break;

      const last = page[page.length - 1];
      const nextCursor = last.pagingToken ?? last.id;
      if (!nextCursor) break;
      cursor = nextCursor;
      startLedger = undefined;
    }

    return collected;
  }
}

/** Options for constructing an {@link EventCursor}. */
export interface EventCursorOptions {
  /** Soroban RPC server handle used to issue `getEvents` requests. */
  server: SorobanRpc.Server;
  /** Inclusive lower ledger bound of the query window. */
  startLedger: number;
  /** Optional inclusive upper ledger bound (enforced client-side). */
  endLedger?: number;
  /** Topic names (e.g. `'swap'`) to match; omitted means all topics. */
  topics?: string[];
  /** Optional contract IDs to scope the query to. */
  contractIds?: string[];
  /** Events requested per RPC page. Defaults to 200, capped at 10 000. */
  pageSize?: number;
  /** Optional cap on the total number of events collected. */
  maxEvents?: number;
}

/** RPC topic-segment wildcard. */
export const TOPIC_WILDCARD = "*";

/** Default (and minimum useful) page size for `getEvents` pagination. */
export const DEFAULT_EVENT_PAGE_SIZE = 200;

/** Soroban RPC refuses `limit` values above this. */
export const MAX_EVENT_PAGE_SIZE = 10000;

/**
 * Encode a CoralSwap topic name as an RPC topic-filter segment.
 *
 * The RPC expects each segment to be the base64 XDR encoding of the `ScVal`
 * that appears in the event's topic list — for CoralSwap contract events the
 * first topic is always an `scvSymbol` of the event name.
 */
export function encodeEventTopic(topic: string): string {
  if (topic === TOPIC_WILDCARD) return topic;
  return xdr.ScVal.scvSymbol(topic).toXDR("base64");
}

/**
 * Build the `topics` field of an RPC event filter: one matcher (array of
 * segments) per requested topic, all OR-ed together by the RPC.
 */
export function buildTopicMatchers(topics: string[]): string[][] {
  return topics.map((topic) => [encodeEventTopic(topic)]);
}

function clampPageSize(pageSize?: number): number {
  if (pageSize === undefined) return DEFAULT_EVENT_PAGE_SIZE;
  if (!Number.isFinite(pageSize) || pageSize < 1) return DEFAULT_EVENT_PAGE_SIZE;
  return Math.min(Math.floor(pageSize), MAX_EVENT_PAGE_SIZE);
}
import { xdr, rpc } from "@stellar/stellar-sdk";
import { ValidationError } from "@/errors";
import { EventParser } from "./events";
import { CoralSwapEvent } from "@/types/events";

/**
 * Lowest ledger sequence that can legally be passed as `startLedger`.
 * Ledger 0 does not exist, so anchoring must never clamp below this.
 */
export const MIN_START_LEDGER = 1;

/** Maximum number of events that can be requested in a single scan call. */
export const MAX_EVENT_LIMIT = 10_000;

/**
 * Decode a topic segment from a `getEvents` **response** back to its symbol.
 *
 * The counterpart to the encoding done by `encodeTopics`. Response topics
 * arrive either already parsed into `xdr.ScVal`s or, over raw JSON-RPC, as
 * base64 XDR strings — both are handled.
 *
 * A bare, unencoded string (e.g. the literal `"swap"`) is deliberately **not**
 * accepted and decodes to `""`. Real RPC never returns one, so tolerating it
 * would only let hand-rolled test fixtures paper over the raw-string topic bug
 * this helper is meant to surface.
 *
 * @param topic - A topic segment from an event response.
 * @returns The decoded symbol/string, or `""` if it is not valid topic XDR.
 */
export function decodeEventTopic(topic: unknown): string {
  if (topic === null || topic === undefined) return "";

  let val: xdr.ScVal;
  if (typeof topic === "string") {
    try {
      val = xdr.ScVal.fromXdr(topic, "base64");
    } catch {
      return "";
    }
  } else {
    val = topic as xdr.ScVal;
  }

  try {
    switch (val.type) {
      case "scvSymbol":
        return val.sym.toString();
      case "scvString":
        return val.str.toString();
      default:
        return "";
    }
  } catch {
    return "";
  }
}

export interface EventCursorOptions {
  /** How many ledgers to look back when anchoring the initial cursor. */
  defaultWindow?: number;
  /** Default per-request limit passed to getEvents. */
  defaultLimit?: number;
}

/**
 * Paging metadata attached to every {@link EventCursor} and
 * {@link TypedEventCursor} scan result.
 *
 * Consumers can use `hasMore` / `nextCursor` to drive further pages
 * without pre-querying total counts.
 */
export interface PageInfo {
  /** Ledger the scan started from. */
  startLedger?: number;
  /** Ledger sequence of the last event returned (or the scan end). */
  endLedger?: number;
  /** Event position within `endLedger`, when supplied by the RPC response. */
  endIndexWithinLedger?: number;
  /** Per-request page limit that was used. */
  limit?: number;
  /**
   * `true` when the response page was full — further pages likely exist.
   * Equivalent to `hasNextPage` on the result object.
   */
  hasMore?: boolean;
  /**
   * Opaque RPC cursor string to resume from on the next request.
   * `null` when the result set is exhausted.
   */
  nextCursor?: string | null;
}

/**
 * An array of `T` augmented with cursor-paging metadata so callers can
 * drive subsequent pages without hand-rolling their own caps.
 *
 * @example
 * ```ts
 * const result = await cursor.scan({ limit: 200 });
 * processEvents(result);           // still a plain array
 * if (result.hasNextPage) {
 *   const next = await cursor.scan({ limit: 200 }); // cursor already advanced
 * }
 * ```
 */
export type ScanResult<T> = T[] & {
  /** Full paging metadata for the completed scan. */
  pageInfo: PageInfo;
  /**
   * `true` when the last page hit the limit and further pages may exist.
   * Shorthand for `pageInfo.hasMore`.
   */
  hasNextPage: boolean;
};

/**
 * EventCursor — shared utility to scan Soroban `getEvents` safely and
 * consistently across modules.
 *
 * Behaviour highlights:
 * - Anchors an initial cursor by calling `server.getLatestLedger()` and
 *   using `latestLedger - defaultWindow` (clamped to 0). This guarantees
 *   we never default to ledger 0/1 arbitrarily.
 * - Encodes topic filters as base64 XDR `ScVal` via
 *   `xdr.ScVal.scvSymbol(...).toXdr('base64')` so callers must not pass
 *   raw strings directly to RPC filters.
 * - Persists a cursor in-memory per-instance and advances it as scans
 *   progress.
 * - Handles pagination by preferring the RPC's opaque cursor. If a response
 *   does not include one, the fallback resumes at the last event's ledger and
 *   de-duplicates by its `(ledger,indexWithinLedger)` position instead of
 *   skipping the remainder of a page-spanning ledger.
 *
 * Usage example:
 *
 * ```ts
 * const cursor = new EventCursor(server);
 * // scan for "swap" topic from a pair contract
 * const events = await cursor.scan({
 *   contractIds: [pairAddress],
 *   topics: ["swap"],
 *   limit: 500,
 * });
 * ```
 */
export class EventCursor {
  private server: rpc.Server;
  private cursor?: number;
  private readonly defaultWindow: number;
  private readonly defaultLimit: number;

  constructor(server: rpc.Server, opts: EventCursorOptions = {}) {
    this.server = server;
    this.defaultWindow = opts.defaultWindow ?? 1000;
    this.defaultLimit = opts.defaultLimit ?? 200;
  }

  /** Reset the stored cursor. Useful for tests. */
  reset(): void {
    this.cursor = undefined;
  }

  private async anchorIfNeeded(): Promise<void> {
    if (this.cursor !== undefined) return;
    const latest = await this.server.getLatestLedger();
    const seq = typeof latest.sequence === 'number' ? latest.sequence : Number(latest.sequence);
    // Clamp to MIN_START_LEDGER, not 0: ledger 0 does not exist, and RPC
    // rejects `startLedger: 0`. On a young network (or a large defaultWindow)
    // `seq - defaultWindow` goes non-positive, which is the zero-anchored
    // cursor bug this utility exists to prevent.
    this.cursor = Math.max(MIN_START_LEDGER, seq - this.defaultWindow);
  }

  private encodeTopics(topics?: string[]): string[][] | undefined {
    if (!topics || topics.length === 0) return undefined;
    // RPC expects an array-of-arrays for topic positions (preserve simple
    // callers by placing all symbols in the first position array).
    const encoded = topics.map((t) => xdr.ScVal.scvSymbol(t).toXdr('base64'));
    return [encoded];
  }

  /**
   * Scan events using the server.getEvents API, handling cursor anchoring,
   * topic encoding, persistence, and simple pagination.
   */
  async scan(params: {
    contractIds?: string[];
    topics?: string[];
    fromLedger?: number;
    toLedger?: number;
    limit?: number;
  } = {}): Promise<Array<rpc.Api.EventResponse> & {
    pageInfo?: {
      startLedger?: number;
      endLedger?: number;
      endIndexWithinLedger?: number;
      limit?: number;
      hasMore?: boolean;
      nextCursor?: string | null;
      [key: string]: unknown;
    };
    truncated?: boolean;
  }> {
    // The anchor only supplies a default start; an explicit fromLedger needs no
    // round-trip to the network tip.
    if (params.fromLedger === undefined) await this.anchorIfNeeded();

    const limit = params.limit ?? this.defaultLimit;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_EVENT_LIMIT) {
      throw new ValidationError(
        `limit must be an integer between 1 and ${MAX_EVENT_LIMIT}, got ${limit}`,
        { field: "limit", constraint: `integer 1-${MAX_EVENT_LIMIT}`, actual: limit },
      );
    }
    const toLedger = params.toLedger; // may be undefined -> will be treated as open

    let startLedger = params.fromLedger ?? this.cursor!;
    const contractIds = params.contractIds ?? [];
    const topics = this.encodeTopics(params.topics);

    const allEvents: rpc.Api.EventResponse[] = [];
    let pageInfo: {
      startLedger?: number;
      endLedger?: number;
      limit?: number;
      hasMore?: boolean;
      nextCursor?: string | null;
      [key: string]: unknown;
    } = {
      startLedger,
      endLedger: startLedger,
      limit,
      hasMore: false,
      nextCursor: null,
    };

    let currentCursor: string | undefined = undefined;
    // Keys of the last ledger's events from the previous page. Only set when
    // that page had no cursor and the next request re-reads the same ledger;
    // events with these keys were already returned and are skipped once.
    let carriedKeys: Set<string> | null = null;

    // The event id is unique per event on a real RPC; fixtures without one
    // fall back to the in-ledger index, then to the position in the page.
    const eventKey = (event: any, pageIndex: number): string => {
      if (typeof event?.id === 'string' && event.id.length > 0) return `id:${event.id}`;
      const indexWithinLedger = Number(event?.indexWithinLedger);
      return Number.isFinite(indexWithinLedger)
        ? `pos:${event?.ledger}:${indexWithinLedger}`
        : `page:${event?.ledger}:${pageIndex}`;
    };

    while (true) {
      // Soroban RPC rejects a request that carries both a cursor and a ledger
      // range: the first page is fetched by ledger range, every following
      // page continues from the cursor of the previous one so that events
      // beyond the page limit inside a single ledger are never skipped.
      const request: Record<string, unknown> = {
        ...(currentCursor ? {} : { startLedger }),
        filters: [
          {
            type: 'contract',
            contractIds,
            topics: topics ?? [],
          },
        ],
        limit,
      };

      if (currentCursor) {
        request.cursor = currentCursor;
      }

      const res = await this.server.getEvents(request as any);
      const events = Array.isArray(res?.events) ? res.events : [];
      if (events.length === 0) {
        if (typeof res?.latestLedger === 'number') this.cursor = res.latestLedger;
        break;
      }

      const carried: Set<string> | null = carriedKeys;
      // On a cursor-less re-read, skip what the previous page already returned:
      // events before the re-read ledger (an RPC never sends them; adapters
      // that ignore startLedger do) and the re-read ledger's carried events.
      const newEvents = carried
        ? (events as rpc.Api.EventResponse[]).filter(
            (event, index) =>
              !(typeof event?.ledger === 'number' && event.ledger < startLedger) &&
              !carried.has(eventKey(event, index))
          )
        : (events as rpc.Api.EventResponse[]);
      allEvents.push(...newEvents);

      const lastEvent = events[events.length - 1] as any;
      const lastLedger =
        lastEvent?.ledger ??
          (typeof res.latestLedger === 'number' ? res.latestLedger : undefined);
      const lastIndexWithinLedger = Number(lastEvent?.indexWithinLedger);

      const resCursor =
        typeof res?.cursor === "string" && res.cursor.length > 0
          ? res.cursor
          : typeof lastEvent?.pagingToken === "string"
          ? lastEvent.pagingToken
          : null;

      if (lastLedger !== undefined) {
        pageInfo = {
          startLedger,
          endLedger: lastLedger,
          endIndexWithinLedger: Number.isFinite(lastIndexWithinLedger)
            ? lastIndexWithinLedger
            : undefined,
          limit,
          hasMore: events.length >= limit,
          nextCursor: resCursor,
        };
      }

      if (lastLedger === undefined) break;

      if (resCursor) {
        // A cursor that does not advance would re-request the same page forever.
        if (resCursor === currentCursor) break;
        currentCursor = resCursor;
        this.cursor = lastLedger;
        carriedKeys = null;
      } else {
        // Do not advance to ledger + 1: the page may have ended halfway
        // through a ledger. Re-requesting the same ledger and filtering by
        // position preserves the remaining events in cursor-less fixtures and
        // RPC adapters while still terminating on a repeated page.
        startLedger = lastLedger;
        this.cursor = startLedger;
        carriedKeys = new Set(
          (events as any[])
            .map((event, index) => (event?.ledger === lastLedger ? eventKey(event, index) : null))
            .filter((key): key is string => key !== null)
        );
      }

      if (toLedger !== undefined && lastLedger > toLedger) break;
      if (events.length < limit || newEvents.length === 0) break;
    }

    const pagedEvents = allEvents as typeof allEvents & {
      pageInfo?: typeof pageInfo;
      truncated?: boolean;
    };
    pagedEvents.pageInfo = pageInfo;
    pagedEvents.truncated = (pageInfo.hasMore ?? false) || allEvents.length >= limit;
    return pagedEvents;
  }
}

/**
 * Per-scan overrides for a {@link TypedEventCursor}. The `contractIds`/`topics`
 * filters are fixed for the lifetime of the cursor (they are the whole point of
 * composing a single filtered cursor), so only the ledger window and page limit
 * are adjustable here.
 */
export interface TypedEventScanParams {
  /** Explicit start ledger. Defaults to the cursor's anchored position. */
  fromLedger?: number;
  /** Explicit end ledger. When omitted the scan runs to the chain head. */
  toLedger?: number;
  /** Per-request page limit passed through to `getEvents`. */
  limit?: number;
}

/**
 * TypedEventCursor — a single, filtered, cursor-pagination-aware stream of
 * typed {@link CoralSwapEvent}s.
 *
 * Composed listeners historically forked topic filtering per module, each
 * re-issuing `getEvents` and re-decoding raw responses. This cursor bakes the
 * contract and topic filters in once (applied at the cursor level via the
 * shared {@link EventCursor}) and decodes every page through the shared
 * {@link EventParser}, so multiple listeners can compose over one cursor
 * instead of each re-filtering.
 *
 * Pagination semantics are inherited verbatim from {@link EventCursor}:
 * ledger-window anchoring against `getLatestLedger()`, base64-XDR topic
 * encoding, in-memory cursor advancement, and full-page pagination.
 *
 * @example
 * ```ts
 * const cursor = client.allEvents(pairAddress, ["swap", "sync"]);
 * for await (const event of cursor.stream()) {
 *   if (event.type === "swap") console.log(event.amountIn, event.amountOut);
 * }
 * ```
 */
export class TypedEventCursor {
  private readonly cursor: EventCursor;
  private readonly parser: EventParser;
  private readonly contractId?: string;
  private readonly topicFilters?: string[];

  /**
   * @param server - Soroban RPC server used for `getEvents`.
   * @param contractId - Contract whose events are streamed. When omitted,
   *   events from any contract are returned (still topic-filtered).
   * @param filters - Topic symbols to filter on at the cursor level (e.g.
   *   `["swap", "sync"]`). Omit for all recognised topics.
   * @param opts - Ledger-window / page-limit defaults for the underlying cursor.
   */
  constructor(
    server: rpc.Server,
    contractId?: string,
    filters?: string[],
    opts: EventCursorOptions = {},
  ) {
    this.cursor = new EventCursor(server, opts);
    this.parser = new EventParser(contractId ? [contractId] : []);
    this.contractId = contractId;
    this.topicFilters = filters;
  }

  /** Reset the underlying cursor position. Useful for tests / re-scans. */
  reset(): void {
    this.cursor.reset();
  }

  /**
   * Scan the next window and return the decoded, typed events.
   *
   * Applies the cursor's fixed contract/topic filters, advances the shared
   * pagination cursor, and decodes each raw response into a typed event
   * (undecodable / unrecognised entries are dropped).
   *
   * The returned value is a plain array extended with `.pageInfo` and
   * `.hasNextPage` so callers can drive subsequent pages without
   * pre-querying total counts or hand-rolling their own caps.
   */
  async scan(params: TypedEventScanParams = {}): Promise<ScanResult<CoralSwapEvent>> {
    const raw = await this.cursor.scan({
      contractIds: this.contractId ? [this.contractId] : [],
      topics: this.topicFilters,
      fromLedger: params.fromLedger,
      toLedger: params.toLedger,
      limit: params.limit,
    });
    const decoded = this.decode(raw);
    const pageInfo: PageInfo = raw.pageInfo ?? {};
    const result = Object.assign(decoded, {
      pageInfo,
      hasNextPage: pageInfo.hasMore ?? false,
    }) as ScanResult<CoralSwapEvent>;
    return result;
  }

  /**
   * Stream the decoded, typed events one at a time.
   *
   * A thin async-iterable wrapper over {@link scan} so listeners can consume
   * the filtered cursor with `for await`.
   */
  async *stream(
    params: TypedEventScanParams = {},
  ): AsyncGenerator<CoralSwapEvent, void, unknown> {
    for (const event of await this.scan(params)) {
      yield event;
    }
  }

  private decode(raw: rpc.Api.EventResponse[]): CoralSwapEvent[] {
    const decoded: CoralSwapEvent[] = [];
    for (const event of raw) {
      const typed = this.parser.fromEventResponse(event);
      if (typed) decoded.push(typed);
    }
    return decoded;
  }
}


export default EventCursor;
