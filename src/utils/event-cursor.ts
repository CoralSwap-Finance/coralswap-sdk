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
