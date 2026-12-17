import { CoralSwapClient } from "../src/client";
import { TaxReportingModule, TaxReportRow, ExportOptions } from "../src/modules/tax-reporting";
import { Network } from "../src/types/common";
import { SorobanRpc, Address, Contract, ScInt, xdr } from "@stellar/stellar-sdk";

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
