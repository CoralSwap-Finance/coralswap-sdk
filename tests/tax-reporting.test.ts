import { CoralSwapClient } from "../src/client";
import { TaxReportingModule, TaxReportRow, ExportOptions } from "../src/modules/tax-reporting";
import { Network } from "../src/types/common";
import { SorobanRpc, Address, Contract, ScInt, xdr } from "@stellar/stellar-sdk";
import { rpc as SorobanRpc, xdr } from "@stellar/stellar-sdk";

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

const CLIENT_SECRET =
  "SB6K2AINTGNYBFX4M7TRPGSKQ5RKNOXXWB7UZUHRYOVTM7REDUGECKZU";

const USER = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const OTHER_USER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const PAIR = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const TOKEN_A = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";
const TOKEN_B = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAFCT4";

const CLOSED_AT = new Date(1_700_000_000_000).toISOString();

// ---------------------------------------------------------------------------
// Real XDR event fixtures
// ---------------------------------------------------------------------------
//
// These builders emit the exact shapes a live Soroban RPC produces: topic
// segments and payloads are encoded to base64 ScVal XDR and decoded back
// through the SDK, exactly like the RPC wire format and its client-side
// parser (`parsers.parseRawEvents`). Anything the module cannot decode from
// these fixtures is a bug it would also hit against a real network.

const scvSymbol = (name: string) => xdr.ScVal.scvSymbol(name);

const scvAddress = (address: string) => Address.fromString(address).toScVal();

const scvI128 = (value: bigint) =>
  new ScInt(value, { type: "i128" }).toScVal();

const scvU32 = (value: number) => xdr.ScVal.scvU32(value);

function scvMap(entries: Array<[string, xdr.ScVal]>): xdr.ScVal {
  return xdr.ScVal.scvMap(
    entries.map(
      ([key, val]) => new xdr.ScMapEntry({ key: scvSymbol(key), val }),
    ),
  );
}

interface SwapFixture {
/**
 * Decode the topic filter of a getEvents request the way a real RPC node does.
 *
 * Filters must be base64-encoded XDR ScVals; a raw string such as `"swap"`
 * throws here so a regression cannot pass by matching the mock literally.
 */
function requestedTopic(req: { filters?: Array<{ topics?: string[][] }> }): string {
  const segment = req.filters?.[0]?.topics?.[0]?.[0];
  if (segment === undefined) return "";
  if (segment === "*") return segment;
  const decoded = xdr.ScVal.fromXdr(segment, "base64");
  if (decoded.type !== "scvSymbol") {
    throw new Error(`topic filter must be an scvSymbol, got ${decoded.type}`);
  }
  return decoded.sym.toString();
}

function makeSwapEvent(opts: {
  sender: string;
  tokenIn: string;
  tokenOut: string;
  amountIn: bigint;
  amountOut: bigint;
  feeBps: number;
  txHash?: string;
  ledgerClosedAt?: string;
  ledger?: number;
}

/** Decoded `getEvents` entry carrying a real swap payload. */
function makeSwapEvent(opts: SwapFixture): Record<string, unknown> {
  const value = scvMap([
    ["sender", scvAddress(opts.sender)],
    ["token_in", scvAddress(opts.tokenIn)],
    ["token_out", scvAddress(opts.tokenOut)],
    ["amount_in", scvI128(opts.amountIn)],
    ["amount_out", scvI128(opts.amountOut)],
    ["fee_bps", scvU32(opts.feeBps)],
  ]);

  const txHash = opts.txHash ?? "abc123txhash";
  return {
    id: `id-${txHash}`,
    type: "contract",
    ledger: opts.ledger ?? 4999,
    ledgerClosedAt: opts.ledgerClosedAt ?? CLOSED_AT,
    pagingToken: `pt-${txHash}`,
    inSuccessfulContractCall: true,
    txHash,
    contractId: new Contract(PAIR),
    topic: [scvSymbol("swap")],
    value,
    // Real getEvents responses carry topics as XDR ScVals, never bare strings.
    topic: [xdr.ScVal.scvSymbol("swap")],
    value: {
      map: () => [
        { key: makeSym("sender"), val: makeAddr(opts.sender) },
        { key: makeSym("token_in"), val: makeAddr(opts.tokenIn) },
        { key: makeSym("token_out"), val: makeAddr(opts.tokenOut) },
        { key: makeSym("amount_in"), val: makeI128(opts.amountIn) },
        { key: makeSym("amount_out"), val: makeI128(opts.amountOut) },
        { key: makeSym("fee_bps"), val: makeU32(opts.feeBps) },
      ],
    },
    txHash: opts.txHash ?? TX_HASH,
    ledgerClosedAt: opts.ledgerClosedAt ?? new Date(1_700_000_000_000).toISOString(),
  };
}

interface LiquidityFixture {
  type: "add_liquidity" | "remove_liquidity";
  provider: string;
  tokenA: string;
  tokenB: string;
  amountA: bigint;
  amountB: bigint;
  liquidity?: bigint;
  txHash?: string;
  ledgerClosedAt?: string;
  ledger?: number;
}

/** Decoded `getEvents` entry carrying a real liquidity payload. */
function makeLiquidityEvent(opts: LiquidityFixture): Record<string, unknown> {
  const value = scvMap([
    ["provider", scvAddress(opts.provider)],
    ["token_a", scvAddress(opts.tokenA)],
    ["token_b", scvAddress(opts.tokenB)],
    ["amount_a", scvI128(opts.amountA)],
    ["amount_b", scvI128(opts.amountB)],
    ["liquidity", scvI128(opts.liquidity ?? 1_000_000n)],
  ]);

  const txHash = opts.txHash ?? `tx_${opts.type}`;
  return {
    id: `id-${txHash}`,
    type: "contract",
    ledger: opts.ledger ?? 4998,
    ledgerClosedAt: opts.ledgerClosedAt ?? CLOSED_AT,
    pagingToken: `pt-${txHash}`,
    inSuccessfulContractCall: true,
    txHash,
    contractId: new Contract(PAIR),
    topic: [scvSymbol(opts.type)],
    value,
    topic: [xdr.ScVal.scvSymbol(opts.type)],
    value: {
      map: () => [
        { key: makeSym("provider"), val: makeAddr(opts.provider) },
        { key: makeSym("token_a"), val: makeAddr(opts.tokenA) },
        { key: makeSym("token_b"), val: makeAddr(opts.tokenB) },
        { key: makeSym("amount_a"), val: makeI128(opts.amountA) },
        { key: makeSym("amount_b"), val: makeI128(opts.amountB) },
      ],
    },
    txHash: opts.txHash ?? TX_HASH,
    ledgerClosedAt: opts.ledgerClosedAt ?? new Date(1_700_000_000_000).toISOString(),
  };
}

function mockEventsResponse(
  events: Record<string, unknown>[],
): SorobanRpc.Api.GetEventsResponse {
  return {
    latestLedger: 5000,
    events: events as unknown as SorobanRpc.Api.EventResponse[],
  };
}

/** Decode a request topic matcher segment back to its symbol name. */
function topicNames(request: SorobanRpc.Server.GetEventsRequest): string[] {
  const matchers = request.filters?.[0]?.topics ?? [];
  return matchers.map((segments) => {
    const first = segments[0];
    if (first === "*") return "*";
    return xdr.ScVal.fromXDR(first, "base64").sym().toString();
  });
}

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------

describe("TaxReportingModule.exportTradeHistory()", () => {
  let client: CoralSwapClient;
  let tax: TaxReportingModule;

  beforeEach(() => {
    client = new CoralSwapClient({
      network: Network.TESTNET,
      secretKey: CLIENT_SECRET,
    });

    jest.spyOn(client, "getCurrentLedger").mockResolvedValue(5000);

    // EventCursor.anchorIfNeeded() reads the chain tip straight off the server.
    // Without this stub the suite makes a live RPC call, so it passes slowly,
    // times out, or fails depending on network reachability.
    jest
      .spyOn(client.server, "getLatestLedger")
      .mockResolvedValue({ sequence: 5000 } as unknown as Awaited<
        ReturnType<typeof client.server.getLatestLedger>
      >);

    tax = new TaxReportingModule(client);
  });

  afterEach(() => jest.restoreAllMocks());

  /** Export with a stubbed single-page event stream. */
  async function exportWith(
    events: Record<string, unknown>[],
    options: ExportOptions = {},
  ): Promise<string> {
    jest
      .spyOn(client.server, "getEvents")
      .mockResolvedValue(mockEventsResponse(events));
    return tax.exportTradeHistory(USER, options);
  }

  // -------------------------------------------------------------------------
  // CSV format tests
  // -------------------------------------------------------------------------

  it("returns CSV with correct headers", async () => {
    const csv = await exportWith([]);
    expect(csv.split("\n")[0]).toBe(
      "Date,Type,Token In,Amount In,Token Out,Amount Out,Fee,USD Value,Tx Hash",
    );
  });

  it("returns only the header row when the RPC returns no events", async () => {
    const csv = await exportWith([]);
    expect(csv.split("\n")).toHaveLength(1);
  });

  it("returns one CSV row per reportable event", async () => {
    const csv = await exportWith([
      makeSwapEvent({
        sender: USER, tokenIn: TOKEN_A, tokenOut: TOKEN_B,
        amountIn: 10_000_000n, amountOut: 9_500_000n, feeBps: 30,
      }),
      makeLiquidityEvent({
        type: "add_liquidity", provider: USER,
        tokenA: TOKEN_A, tokenB: TOKEN_B,
        amountA: 50_000_000n, amountB: 100_000_000n,
      }),
    ]);

    expect(csv.split("\n")).toHaveLength(3); // header + swap + liquidity row
  });
    jest.spyOn(client.server, "getEvents").mockImplementation(async (req) => {
      const topic = requestedTopic(req);
      return mockEventsResponse(topic === "swap" ? [swapEv] : []);
    });

  it("decodes amounts, fee and tx hash from real swap payloads", async () => {
    const csv = await exportWith([
      makeSwapEvent({
        sender: USER, tokenIn: TOKEN_A, tokenOut: TOKEN_B,
        amountIn: 10_000_000n, // 1.0 token
        amountOut: 9_500_000n, // 0.95 token
        feeBps: 30,            // 30 bps of 1.0 = 0.003
        txHash: "tx_real_payload",
      }),
    ]);

    const dataRow = csv.split("\n")[1];
    expect(dataRow).toContain("swap");
    expect(dataRow).toContain(TOKEN_A);
    expect(dataRow).toContain(TOKEN_B);
    expect(dataRow).toContain("1.0000000"); // amountIn
    expect(dataRow).toContain("0.9500000"); // amountOut
    expect(dataRow).toContain("0.0030000"); // fee
    expect(dataRow).toContain("tx_real_payload");
  });

  it("emits token addresses for both legs of the trade", async () => {
    const json = await exportWith(
      [
        makeSwapEvent({
          sender: USER, tokenIn: TOKEN_A, tokenOut: TOKEN_B,
          amountIn: 1n, amountOut: 1n, feeBps: 0,
        }),
      ],
      { format: "json" },
    );

    const rows = JSON.parse(json) as TaxReportRow[];
    expect(rows[0].tokenIn).toBe(TOKEN_A);
    expect(rows[0].tokenOut).toBe(TOKEN_B);
  });

  // -------------------------------------------------------------------------
  // Shared cursor usage
  // -------------------------------------------------------------------------

  it("fetches history through the shared EventCursor request contract", async () => {
    const getEventsSpy = jest
      .spyOn(client.server, "getEvents")
      .mockResolvedValue(mockEventsResponse([]));

    await tax.exportTradeHistory(USER);

    expect(getEventsSpy).toHaveBeenCalledTimes(1);
    const request = getEventsSpy.mock.calls[0][0];

    // The whole history window is anchored on startLedger 0 (current ledger
    // 5000 minus the 17280-ledger default window, clamped).
    expect(request.startLedger).toBe(0);

    // Topics must be base64 ScVal XDR matchers for every reportable topic,
    // not bare strings (which match nothing on a real RPC).
    expect(topicNames(request)).toEqual([
      "swap",
      "add_liquidity",
      "remove_liquidity",
    ]);
    expect(request.filters?.[0]?.contractIds).toEqual([]);
    jest.spyOn(client.server, "getEvents").mockImplementation(async (req) => {
      const topic = requestedTopic(req);
      return mockEventsResponse(topic === "swap" ? [swapEv] : []);
    });

    // Pagination-safe page size is always requested.
    expect(request.limit).toBe(200);
  });

  it("scopes requests to endLedger and drops events beyond it", async () => {
    const csv = await exportWith([
      makeSwapEvent({
        sender: USER, tokenIn: TOKEN_A, tokenOut: TOKEN_B,
        amountIn: 1n, amountOut: 1n, feeBps: 0,
        ledger: 4999, txHash: "tx_in_window",
      }),
      makeSwapEvent({
        sender: USER, tokenIn: TOKEN_A, tokenOut: TOKEN_B,
        amountIn: 1n, amountOut: 1n, feeBps: 0,
        ledger: 6000, txHash: "tx_after_window",
      }),
    ]);

    expect(csv).toContain("tx_in_window");
    expect(csv).not.toContain("tx_after_window");
  });

  it("honours an explicit toLedger export bound", async () => {
    const ledgerSpy = jest.spyOn(client, "getCurrentLedger");
    const getEventsSpy = jest
      .spyOn(client.server, "getEvents")
      .mockResolvedValue(mockEventsResponse([]));

    await tax.exportTradeHistory(USER, { toLedger: 4500 });

    // The explicit bound replaces the current-ledger lookup entirely.
    expect(ledgerSpy).not.toHaveBeenCalled();
    expect(getEventsSpy).toHaveBeenCalledTimes(1);
  });

  it("follows RPC pagination across pages", async () => {
    const pageOneEvents = [
      makeSwapEvent({
        sender: USER, tokenIn: TOKEN_A, tokenOut: TOKEN_B,
        amountIn: 1n, amountOut: 1n, feeBps: 0,
        ledger: 4998, txHash: "tx_page1_a",
      }),
      makeSwapEvent({
        sender: USER, tokenIn: TOKEN_A, tokenOut: TOKEN_B,
        amountIn: 2n, amountOut: 2n, feeBps: 0,
        ledger: 4999, txHash: "tx_page1_b",
      }),
    ];
    const pageTwoEvents = [
      makeLiquidityEvent({
        type: "remove_liquidity", provider: USER,
        tokenA: TOKEN_A, tokenB: TOKEN_B,
        amountA: 3n, amountB: 4n, ledger: 4997, txHash: "tx_page2",
      }),
    ];

    const getEventsSpy = jest
      .spyOn(client.server, "getEvents")
      .mockImplementation(async (request) => {
        const cursor = request.cursor;
        if (cursor) return mockEventsResponse(pageTwoEvents);
        return mockEventsResponse(pageOneEvents);
      });

    const json = await tax.exportTradeHistory(USER, {
      format: "json",
      pageSize: 2,
    jest.spyOn(client.server, "getEvents").mockImplementation(async (req) => {
      const topic = requestedTopic(req);
      return mockEventsResponse(topic === "swap" ? [swapEv] : []);
    });

    expect(getEventsSpy).toHaveBeenCalledTimes(2);

    const first = getEventsSpy.mock.calls[0][0];
    expect(first.startLedger).toBe(0);
    expect(first.cursor).toBeUndefined();
    expect(first.limit).toBe(2);

    const second = getEventsSpy.mock.calls[1][0];
    expect(second.cursor).toBe("pt-tx_page1_b");
    expect(second.startLedger).toBeUndefined();

    const rows = JSON.parse(json) as TaxReportRow[];
    expect(rows.map((r) => r.txHash).sort()).toEqual([
      "tx_page1_a",
      "tx_page1_b",
      "tx_page2",
    ]);
  });

  // -------------------------------------------------------------------------
  // JSON format test
  // -------------------------------------------------------------------------

  it("returns valid JSON array when format is json", async () => {
    const json = await exportWith(
      [
        makeSwapEvent({
          sender: USER, tokenIn: TOKEN_A, tokenOut: TOKEN_B,
          amountIn: 10_000_000n, amountOut: 9_000_000n, feeBps: 30,
        }),
      ],
      { format: "json" },
    );
    const swapEv = makeSwapEvent({
      sender: USER,
      tokenIn: TOKEN_A,
      tokenOut: TOKEN_B,
      amountIn: 10_000_000n,
      amountOut: 9_000_000n,
      feeBps: 30,
    });

    jest.spyOn(client.server, "getEvents").mockImplementation(async (req) => {
      const topic = requestedTopic(req);
      return mockEventsResponse(topic === "swap" ? [swapEv] : []);
    });

    const parsed = JSON.parse(json) as TaxReportRow[];
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].type).toBe("swap");
    expect(parsed[0].txHash).toBe("abc123txhash");
    expect(parsed[0].usdValue).toBe("0.00");
  });

  it("returns an empty JSON array when there are no events", async () => {
    const json = await exportWith([], { format: "json" });
    expect(JSON.parse(json)).toEqual([]);
  });

  // -------------------------------------------------------------------------
  // Liquidity events
  // -------------------------------------------------------------------------

  it("includes add_liquidity events with decoded amounts", async () => {
    const json = await exportWith(
      [
        makeLiquidityEvent({
          type: "add_liquidity", provider: USER,
          tokenA: TOKEN_A, tokenB: TOKEN_B,
          amountA: 50_000_000n, amountB: 100_000_000n,
          liquidity: 70_710_678n,
        }),
      ],
      { format: "json" },
    );
  it("includes add_liquidity events", async () => {
    const addEv = makeLiquidityEvent({
      type: "add_liquidity",
      provider: USER,
      tokenA: TOKEN_A,
      tokenB: TOKEN_B,
      amountA: 50_000_000n,
      amountB: 100_000_000n,
    });

    jest.spyOn(client.server, "getEvents").mockImplementation(async (req) => {
      const topic = requestedTopic(req);
      if (topic === "add_liquidity") return mockEventsResponse([addEv]);
      return mockEventsResponse([]);
    });

    const rows = JSON.parse(json) as TaxReportRow[];
    const liq = rows.find((r) => r.type === "add_liquidity");
    expect(liq).toBeDefined();
    expect(liq!.tokenIn).toBe(TOKEN_A);
    expect(liq!.tokenOut).toBe(TOKEN_B);
    expect(liq!.amountIn).toBe("5.0000000");
    expect(liq!.amountOut).toBe("10.0000000");
    expect(liq!.fee).toBe("0.0000000");
  });

  it("includes remove_liquidity events", async () => {
    const json = await exportWith(
      [
        makeLiquidityEvent({
          type: "remove_liquidity", provider: USER,
          tokenA: TOKEN_A, tokenB: TOKEN_B,
          amountA: 20_000_000n, amountB: 40_000_000n,
        }),
      ],
      { format: "json" },
    );
    const removeEv = makeLiquidityEvent({
      type: "remove_liquidity",
      provider: USER,
      tokenA: TOKEN_A,
      tokenB: TOKEN_B,
      amountA: 20_000_000n,
      amountB: 40_000_000n,
    });

    jest.spyOn(client.server, "getEvents").mockImplementation(async (req) => {
      const topic = requestedTopic(req);
      if (topic === "remove_liquidity") return mockEventsResponse([removeEv]);
      return mockEventsResponse([]);
    });

    const rows = JSON.parse(json) as TaxReportRow[];
    const liq = rows.find((r) => r.type === "remove_liquidity");
    expect(liq).toBeDefined();
    expect(liq!.amountIn).toBe("2.0000000");
    expect(liq!.amountOut).toBe("4.0000000");
  });

  // -------------------------------------------------------------------------
  // Date filtering
  // -------------------------------------------------------------------------

  it("filters events by fromDate", async () => {
    const oldDate = new Date("2023-01-01T00:00:00Z").toISOString();
    const newDate = new Date("2024-06-01T00:00:00Z").toISOString();

    const json = await exportWith(
      [
        makeSwapEvent({
          sender: USER, tokenIn: TOKEN_A, tokenOut: TOKEN_B,
          amountIn: 1_000_000n, amountOut: 900_000n, feeBps: 30,
          ledgerClosedAt: oldDate, txHash: "oldtxhash",
        }),
        makeSwapEvent({
          sender: USER, tokenIn: TOKEN_A, tokenOut: TOKEN_B,
          amountIn: 2_000_000n, amountOut: 1_800_000n, feeBps: 30,
          ledgerClosedAt: newDate, txHash: "newtxhash",
        }),
      ],
      { format: "json", fromDate: new Date("2024-01-01") },
    );
    const oldEv = makeSwapEvent({
      sender: USER, tokenIn: TOKEN_A, tokenOut: TOKEN_B,
      amountIn: 1_000_000n, amountOut: 900_000n, feeBps: 30,
      ledgerClosedAt: oldDate,
    });
    const newEv = makeSwapEvent({
      sender: USER, tokenIn: TOKEN_A, tokenOut: TOKEN_B,
      amountIn: 2_000_000n, amountOut: 1_800_000n, feeBps: 30,
      txHash: "newtxhash",
      ledgerClosedAt: newDate,
    });

    jest.spyOn(client.server, "getEvents").mockImplementation(async (req) => {
      const topic = requestedTopic(req);
      return mockEventsResponse(topic === "swap" ? [oldEv, newEv] : []);
    });

    const rows = JSON.parse(json) as TaxReportRow[];
    expect(rows).toHaveLength(1);
    expect(rows[0].txHash).toBe("newtxhash");
  });

  it("filters events by toDate", async () => {
    const oldDate = new Date("2023-01-01T00:00:00Z").toISOString();
    const newDate = new Date("2024-06-01T00:00:00Z").toISOString();

    const json = await exportWith(
      [
        makeSwapEvent({
          sender: USER, tokenIn: TOKEN_A, tokenOut: TOKEN_B,
          amountIn: 1_000_000n, amountOut: 900_000n, feeBps: 30,
          ledgerClosedAt: oldDate, txHash: "oldtxhash",
        }),
        makeSwapEvent({
          sender: USER, tokenIn: TOKEN_A, tokenOut: TOKEN_B,
          amountIn: 2_000_000n, amountOut: 1_800_000n, feeBps: 30,
          ledgerClosedAt: newDate, txHash: "newtxhash",
        }),
      ],
      { format: "json", toDate: new Date("2023-12-31") },
    );
    const oldEv = makeSwapEvent({
      sender: USER, tokenIn: TOKEN_A, tokenOut: TOKEN_B,
      amountIn: 1_000_000n, amountOut: 900_000n, feeBps: 30,
      txHash: "oldtxhash",
      ledgerClosedAt: oldDate,
    });
    const newEv = makeSwapEvent({
      sender: USER, tokenIn: TOKEN_A, tokenOut: TOKEN_B,
      amountIn: 2_000_000n, amountOut: 1_800_000n, feeBps: 30,
      ledgerClosedAt: newDate,
    });

    jest.spyOn(client.server, "getEvents").mockImplementation(async (req) => {
      const topic = requestedTopic(req);
      return mockEventsResponse(topic === "swap" ? [oldEv, newEv] : []);
    });

    const rows = JSON.parse(json) as TaxReportRow[];
    expect(rows).toHaveLength(1);
    expect(rows[0].txHash).toBe("oldtxhash");
  });

  it("formats dates in the requested timezone", async () => {
    const closedAt = "2024-06-01T12:00:00Z";

    const json = await exportWith(
      [
        makeSwapEvent({
          sender: USER, tokenIn: TOKEN_A, tokenOut: TOKEN_B,
          amountIn: 1n, amountOut: 1n, feeBps: 0,
          ledgerClosedAt: closedAt,
        }),
      ],
      { format: "json", timezone: "America/New_York" },
    );
  it("excludes swap events from other senders", async () => {
    const OTHER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
    const otherEv = makeSwapEvent({
      sender: OTHER,
      tokenIn: TOKEN_A,
      tokenOut: TOKEN_B,
      amountIn: 1_000_000n,
      amountOut: 900_000n,
      feeBps: 30,
    });

    jest.spyOn(client.server, "getEvents").mockImplementation(async (req) => {
      const topic = requestedTopic(req);
      return mockEventsResponse(topic === "swap" ? [otherEv] : []);
    });

    const rows = JSON.parse(json) as TaxReportRow[];
    // 2024-06-01T12:00:00Z is 08:00 in New York (UTC-4 in June).
    expect(rows[0].date).toContain("06/01/2024");
    expect(rows[0].date).toContain("08:00:00");
  });

  // -------------------------------------------------------------------------
  // Filters out events from other addresses
  // -------------------------------------------------------------------------

  it("excludes swap events from other senders", async () => {
    const json = await exportWith(
      [
        makeSwapEvent({
          sender: OTHER_USER, tokenIn: TOKEN_A, tokenOut: TOKEN_B,
          amountIn: 1_000_000n, amountOut: 900_000n, feeBps: 30,
          txHash: "other_swap",
        }),
        makeLiquidityEvent({
          type: "add_liquidity", provider: OTHER_USER,
          tokenA: TOKEN_A, tokenB: TOKEN_B,
          amountA: 1n, amountB: 1n, txHash: "other_liquidity",
        }),
      ],
      { format: "json" },
    );

    expect(JSON.parse(json)).toEqual([]);
  });

  it("keeps the requested user's events from a mixed stream", async () => {
    const json = await exportWith(
      [
        makeSwapEvent({
          sender: USER, tokenIn: TOKEN_A, tokenOut: TOKEN_B,
          amountIn: 1n, amountOut: 1n, feeBps: 0, txHash: "mine",
        }),
        makeSwapEvent({
          sender: OTHER_USER, tokenIn: TOKEN_A, tokenOut: TOKEN_B,
          amountIn: 1n, amountOut: 1n, feeBps: 0, txHash: "theirs",
        }),
        makeLiquidityEvent({
          type: "add_liquidity", provider: USER,
          tokenA: TOKEN_A, tokenB: TOKEN_B,
          amountA: 1n, amountB: 1n, txHash: "mine_liq",
        }),
      ],
      { format: "json" },
    );

    const rows = JSON.parse(json) as TaxReportRow[];
    expect(rows.map((r) => r.txHash).sort()).toEqual(["mine", "mine_liq"]);
  });

  it("skips payloads that are not reportable CoralSwap events", async () => {
    const json = await exportWith(
      [
        {
          ...makeSwapEvent({
            sender: USER, tokenIn: TOKEN_A, tokenOut: TOKEN_B,
            amountIn: 1n, amountOut: 1n, feeBps: 0,
          }),
          topic: [scvSymbol("sync")],
        },
        // Missing payload entirely.
        { topic: [scvSymbol("swap")], txHash: "no_value" },
      ],
      { format: "json" },
    );

    expect(JSON.parse(json)).toEqual([]);
  });

  // -------------------------------------------------------------------------
  // Validation
  // -------------------------------------------------------------------------

  it("throws ValidationError for invalid address", async () => {
    await expect(tax.exportTradeHistory("NOT_AN_ADDRESS")).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------
// getCostBasis() tests
// ---------------------------------------------------------------------------

describe("TaxReportingModule.getCostBasis()", () => {
  let client: CoralSwapClient;
  let tax: TaxReportingModule;

  beforeEach(() => {
    client = new CoralSwapClient({
      network: Network.TESTNET,
      secretKey: TEST_SECRET,
    });

    jest.spyOn(client, "getCurrentLedger").mockResolvedValue(5000);

    // EventCursor.anchorIfNeeded() reads the chain tip straight off the server.
    // Without this stub the suite makes a live RPC call, so it passes slowly,
    // times out, or fails depending on network reachability.
    jest
      .spyOn(client.server, "getLatestLedger")
      .mockResolvedValue({ sequence: 5000 } as unknown as Awaited<
        ReturnType<typeof client.server.getLatestLedger>
      >);
    tax = new TaxReportingModule(client);
  });

  afterEach(() => jest.restoreAllMocks());

  it("calculates cost basis for a token using FIFO method", async () => {
    const swapEv1 = makeSwapEvent({
      sender: USER,
      tokenIn: TOKEN_A,
      tokenOut: TOKEN_B,
      amountIn: 10_000_000n,
      amountOut: 5_000_000n,
      feeBps: 30,
    });
    const swapEv2 = makeSwapEvent({
      sender: USER,
      tokenIn: TOKEN_A,
      tokenOut: TOKEN_B,
      amountIn: 20_000_000n,
      amountOut: 10_000_000n,
      feeBps: 30,
      txHash: "tx-2",
      ledgerClosedAt: new Date(1_700_000_000_000 + 86_400_000).toISOString(),
    });

    jest.spyOn(client.server, "getEvents").mockImplementation(async (req) => {
      const topic = requestedTopic(req);
      return mockEventsResponse(
        topic === "swap"
          ? [swapEv1, swapEv2]
          : topic === "add_liquidity"
            ? []
            : []
      );
    });

    const basis = await tax.getCostBasis(USER, TOKEN_B, { method: "FIFO" });
    expect(basis.token).toBe(TOKEN_B);
    expect(basis.method).toBe("FIFO");
    expect(basis.disposals).toEqual([]);
  });

  it("handles partial disposal with FIFO accounting", async () => {
    const purchaseEv = makeSwapEvent({
      sender: USER,
      tokenIn: TOKEN_A,
      tokenOut: TOKEN_B,
      amountIn: 10_000_000n,
      amountOut: 5_000_000n,
      feeBps: 30,
    });
    const disposalEv = makeSwapEvent({
      sender: USER,
      tokenIn: TOKEN_B,
      tokenOut: TOKEN_A,
      amountIn: 2_000_000n,
      amountOut: 4_000_000n,
      feeBps: 30,
      txHash: "tx-disposal",
      ledgerClosedAt: new Date(1_700_000_000_000 + 86_400_000).toISOString(),
    });

    jest.spyOn(client.server, "getEvents").mockImplementation(async (req) => {
      const topic = requestedTopic(req);
      return mockEventsResponse(topic === "swap" ? [purchaseEv, disposalEv] : []);
    });

    const basis = await tax.getCostBasis(USER, TOKEN_B, { method: "FIFO" });
    expect(basis.disposals.length).toBeGreaterThan(0);
    expect(basis.disposals[0].quantity).toBe("0.2000000");
  });

  it("throws ValidationError for invalid token address", async () => {
    await expect(
      tax.getCostBasis(USER, "INVALID_TOKEN", { method: "FIFO" })
    ).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------
// getCapitalGains() tests
// ---------------------------------------------------------------------------

describe("TaxReportingModule.getCapitalGains()", () => {
  let client: CoralSwapClient;
  let tax: TaxReportingModule;

  beforeEach(() => {
    client = new CoralSwapClient({
      network: Network.TESTNET,
      secretKey: TEST_SECRET,
    });

    jest.spyOn(client, "getCurrentLedger").mockResolvedValue(5000);

    // EventCursor.anchorIfNeeded() reads the chain tip straight off the server.
    // Without this stub the suite makes a live RPC call, so it passes slowly,
    // times out, or fails depending on network reachability.
    jest
      .spyOn(client.server, "getLatestLedger")
      .mockResolvedValue({ sequence: 5000 } as unknown as Awaited<
        ReturnType<typeof client.server.getLatestLedger>
      >);
    tax = new TaxReportingModule(client);
  });

  afterEach(() => jest.restoreAllMocks());

  it("calculates capital gains for a tax year", async () => {
    const swapEv = makeSwapEvent({
      sender: USER,
      tokenIn: TOKEN_A,
      tokenOut: TOKEN_B,
      amountIn: 10_000_000n,
      amountOut: 9_000_000n,
      feeBps: 30,
      ledgerClosedAt: new Date("2024-06-15T00:00:00Z").toISOString(),
    });

    jest.spyOn(client.server, "getEvents").mockImplementation(async (req) => {
      const topic = requestedTopic(req);
      return mockEventsResponse(topic === "swap" ? [swapEv] : []);
    });

    const gains = await tax.getCapitalGains(USER, 2024);
    expect(gains.period.start).toContain("2024");
    expect(gains.netGain).toBeDefined();
  });

  it("categorizes gains as short-term or long-term based on holding period", async () => {
    jest.spyOn(client.server, "getEvents").mockResolvedValue(
      mockEventsResponse([])
    );
    const gains = await tax.getCapitalGains(USER, 2024);
    expect(gains.shortTermGains).toBeDefined();
    expect(gains.longTermGains).toBeDefined();
    expect(gains.shortTermLosses).toBeDefined();
    expect(gains.longTermLosses).toBeDefined();
  });

  it("respects custom date range in options", async () => {
    jest.spyOn(client.server, "getEvents").mockResolvedValue(
      mockEventsResponse([])
    );

    const fromDate = new Date("2024-03-01");
    const toDate = new Date("2024-06-30");
    const gains = await tax.getCapitalGains(USER, 2024, {
      fromDate,
      toDate,
    });
    expect(gains.period.start).toBe("2024-03-01");
    expect(gains.period.end).toBe("2024-06-30");
  });

  it("throws ValidationError for invalid address", async () => {
    await expect(
      tax.getCapitalGains("NOT_AN_ADDRESS", 2024)
    ).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------
// getEvents topic-filter / ledger-anchoring audit (#437)
// ---------------------------------------------------------------------------

describe("TaxReportingModule getEvents encoding", () => {
  let client: CoralSwapClient;
  let tax: TaxReportingModule;

  beforeEach(() => {
    client = new CoralSwapClient({ network: Network.TESTNET, secretKey: TEST_SECRET });
    jest.spyOn(client, "getCurrentLedger").mockResolvedValue(50_000);

    // EventCursor.anchorIfNeeded() reads the chain tip straight off the server.
    // Without this stub the suite makes a live RPC call, so its result depends
    // on network reachability rather than on the code under test.
    jest
      .spyOn(client.server, "getLatestLedger")
      .mockResolvedValue({ sequence: 50_000 } as unknown as Awaited<
        ReturnType<typeof client.server.getLatestLedger>
      >);
    tax = new TaxReportingModule(client);
  });

  afterEach(() => jest.restoreAllMocks());

  it("encodes every topic filter as a base64 XDR ScVal symbol", async () => {
    const spy = jest
      .spyOn(client.server, "getEvents")
      .mockResolvedValue(mockEventsResponse([]));

    await tax.exportTradeHistory(USER);

    // One query per topic: swap, add_liquidity, remove_liquidity.
    const topics = spy.mock.calls.map(([req]) => requestedTopic(req));
    expect(topics.sort()).toEqual(["add_liquidity", "remove_liquidity", "swap"]);
    for (const [req] of spy.mock.calls) {
      expect(req.filters[0].topics![0][0]).not.toBe("swap");
    }
  });

  it("anchors startLedger to the chain head, never to ledger 0", async () => {
    // Head below the default history window: the old code clamped this to 0.
    jest.spyOn(client, "getCurrentLedger").mockResolvedValue(100);

    // EventCursor.anchorIfNeeded() reads the chain tip straight off the server.
    // Without this stub the suite makes a live RPC call, so its result depends
    // on network reachability rather than on the code under test.
    jest
      .spyOn(client.server, "getLatestLedger")
      .mockResolvedValue({ sequence: 100 } as unknown as Awaited<
        ReturnType<typeof client.server.getLatestLedger>
      >);
    const spy = jest
      .spyOn(client.server, "getEvents")
      .mockResolvedValue(mockEventsResponse([]));

    await tax.exportTradeHistory(USER);

    for (const [req] of spy.mock.calls) {
      expect(req.startLedger).toBeGreaterThanOrEqual(1);
      expect(req.startLedger).toBeLessThanOrEqual(100);
    }
  });

  it("uses the default one-day window when the head allows it", async () => {
    const spy = jest
      .spyOn(client.server, "getEvents")
      .mockResolvedValue(mockEventsResponse([]));

    await tax.exportTradeHistory(USER);

    expect(spy.mock.calls[0][0].startLedger).toBe(50_000 - 17_280);
  });

  it("classifies liquidity rows from the decoded ScVal topic", async () => {
    const addEv = makeLiquidityEvent({
      type: "add_liquidity",
      provider: USER,
      tokenA: TOKEN_A,
      tokenB: TOKEN_B,
      amountA: 10_000_000n,
      amountB: 20_000_000n,
    });
    const removeEv = makeLiquidityEvent({
      type: "remove_liquidity",
      provider: USER,
      tokenA: TOKEN_A,
      tokenB: TOKEN_B,
      amountA: 30_000_000n,
      amountB: 40_000_000n,
    });

    jest.spyOn(client.server, "getEvents").mockImplementation(async (req) => {
      const topic = requestedTopic(req);
      if (topic === "add_liquidity") return mockEventsResponse([addEv]);
      if (topic === "remove_liquidity") return mockEventsResponse([removeEv]);
      return mockEventsResponse([]);
    });

    const rows = JSON.parse(await tax.exportTradeHistory(USER, { format: "json" })) as TaxReportRow[];

    // Both classifications must appear: comparing a raw string against the
    // ScVal topic reported every add_liquidity as a removal.
    expect(rows.map((r) => r.type).sort()).toEqual(["add_liquidity", "remove_liquidity"]);
  });
});
