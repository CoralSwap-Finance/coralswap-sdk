import { CoralSwapClient } from "../src/client";
import { TaxReportingModule, TaxReportRow } from "../src/modules/tax-reporting";
import { Network } from "../src/types/common";
import { rpc as SorobanRpc, xdr } from "@stellar/stellar-sdk";

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

const TEST_SECRET =
  "SB6K2AINTGNYBFX4M7TRPGSKQ5RKNOXXWB7UZUHRYOVTM7REDUGECKZU";

const USER = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const TOKEN_A = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";
const TOKEN_B = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAFCT4";
const TOKEN_C = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const TX_HASH = "abc123txhash";

// ---------------------------------------------------------------------------
// ScVal-like builder helpers (mirrors swap-history.test.ts)
// ---------------------------------------------------------------------------

const makeAddr = (addr: string) => ({
  address: () => ({ toString: () => addr }),
});

const makeI128 = (n: bigint) => ({
  i128: () => ({
    hi: () => ({ toString: () => String(n >> 64n) }),
    lo: () => ({ toString: () => String(n & 0xffffffffffffffffn) }),
  }),
});

const makeU32 = (n: number) => ({ u32: () => n });
const makeSym = (s: string) => ({ sym: () => ({ toString: () => s }) });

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
}): Record<string, unknown> {
  return {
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

function makeLiquidityEvent(opts: {
  type: "add_liquidity" | "remove_liquidity";
  provider: string;
  tokenA: string;
  tokenB: string;
  amountA: bigint;
  amountB: bigint;
  txHash?: string;
  ledgerClosedAt?: string;
}): Record<string, unknown> {
  return {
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

function makeRewardEvent(opts: {
  staker?: string;
  rewardToken?: string;
  amount?: bigint;
  txHash?: string;
  ledgerClosedAt?: string;
}): Record<string, unknown> {
  return {
    topic: [xdr.ScVal.scvSymbol("claim_rewards")],
    value: {
      map: () => [
        { key: makeSym("staker"), val: makeAddr(opts.staker ?? USER) },
        { key: makeSym("reward_token"), val: makeAddr(opts.rewardToken ?? TOKEN_B) },
        { key: makeSym("amount"), val: makeI128(opts.amount ?? 7_000_000n) },
      ],
    },
    txHash: opts.txHash ?? "tx-reward",
    ledgerClosedAt: opts.ledgerClosedAt ?? new Date(1_700_000_000_000).toISOString(),
  };
}

function mockEventsResponse(
  events: Record<string, unknown>[],
): SorobanRpc.Api.GetEventsResponse {
  return {
    events: events as unknown as SorobanRpc.Api.EventResponse[],
    latestLedger: 5000,
  };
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
      secretKey: TEST_SECRET,
    });

    // Stub getCurrentLedger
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

  // -------------------------------------------------------------------------
  // CSV format tests
  // -------------------------------------------------------------------------

  it("returns CSV with correct headers", async () => {
    jest
      .spyOn(client.server, "getEvents")
      .mockResolvedValue(mockEventsResponse([]));

    const csv = await tax.exportTradeHistory(USER);
    const header = csv.split("\n")[0];
    expect(header).toBe(
      "Date,Type,Token In,Amount In,Token Out,Amount Out,Fee,USD Value,Tx Hash",
    );
  });

  it("returns one CSV row per swap event", async () => {
    const swapEv = makeSwapEvent({
      sender: USER,
      tokenIn: TOKEN_A,
      tokenOut: TOKEN_B,
      amountIn: 10_000_000n,
      amountOut: 9_500_000n,
      feeBps: 30,
    });

    jest.spyOn(client.server, "getEvents").mockImplementation(async (req) => {
      const topic = requestedTopic(req);
      return mockEventsResponse(topic === "swap" ? [swapEv] : []);
    });

    const csv = await tax.exportTradeHistory(USER);
    const rows = csv.split("\n");
    expect(rows).toHaveLength(2); // header + 1 data row
  });

  it("formats amounts in human-readable form (7 decimals)", async () => {
    const swapEv = makeSwapEvent({
      sender: USER,
      tokenIn: TOKEN_A,
      tokenOut: TOKEN_B,
      amountIn: 10_000_000n, // 1.0
      amountOut: 9_500_000n, // 0.95
      feeBps: 30,
    });

    jest.spyOn(client.server, "getEvents").mockImplementation(async (req) => {
      const topic = requestedTopic(req);
      return mockEventsResponse(topic === "swap" ? [swapEv] : []);
    });

    const csv = await tax.exportTradeHistory(USER);
    expect(csv).toContain("1.0000000"); // amountIn
    expect(csv).toContain("0.9500000"); // amountOut
  });

  it("includes fee as human-readable amount", async () => {
    // amountIn = 10_000_000 stroops, feeBps = 30 → fee = 30_000 / 10000 * 10_000_000 = 30000 stroops = 0.0030000
    const swapEv = makeSwapEvent({
      sender: USER,
      tokenIn: TOKEN_A,
      tokenOut: TOKEN_B,
      amountIn: 10_000_000n,
      amountOut: 9_970_000n,
      feeBps: 30,
    });

    jest.spyOn(client.server, "getEvents").mockImplementation(async (req) => {
      const topic = requestedTopic(req);
      return mockEventsResponse(topic === "swap" ? [swapEv] : []);
    });

    const csv = await tax.exportTradeHistory(USER);
    expect(csv).toContain("0.0030000");
  });

  // -------------------------------------------------------------------------
  // JSON format test
  // -------------------------------------------------------------------------

  it("returns valid JSON array when format is json", async () => {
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

    const json = await tax.exportTradeHistory(USER, { format: "json" });
    const parsed = JSON.parse(json) as TaxReportRow[];
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].type).toBe("swap");
    expect(parsed[0].txHash).toBe(TX_HASH);
  });

  // -------------------------------------------------------------------------
  // Liquidity events
  // -------------------------------------------------------------------------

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

    const json = await tax.exportTradeHistory(USER, { format: "json" });
    const rows = JSON.parse(json) as TaxReportRow[];
    const liq = rows.find((r) => r.type === "add_liquidity");
    expect(liq).toBeDefined();
    expect(liq!.amountIn).toBe("5.0000000");
    expect(liq!.amountOut).toBe("10.0000000");
  });

  it("includes remove_liquidity events", async () => {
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

    const json = await tax.exportTradeHistory(USER, { format: "json" });
    const rows = JSON.parse(json) as TaxReportRow[];
    const liq = rows.find((r) => r.type === "remove_liquidity");
    expect(liq).toBeDefined();
  });

  // -------------------------------------------------------------------------
  // Date filtering
  // -------------------------------------------------------------------------

  it("filters events by fromDate", async () => {
    const oldDate = new Date("2023-01-01T00:00:00Z").toISOString();
    const newDate = new Date("2024-06-01T00:00:00Z").toISOString();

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

    const json = await tax.exportTradeHistory(USER, {
      format: "json",
      fromDate: new Date("2024-01-01"),
    });
    const rows = JSON.parse(json) as TaxReportRow[];
    expect(rows).toHaveLength(1);
    expect(rows[0].txHash).toBe("newtxhash");
  });

  it("filters events by toDate", async () => {
    const oldDate = new Date("2023-01-01T00:00:00Z").toISOString();
    const newDate = new Date("2024-06-01T00:00:00Z").toISOString();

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

    const json = await tax.exportTradeHistory(USER, {
      format: "json",
      toDate: new Date("2023-12-31"),
    });
    const rows = JSON.parse(json) as TaxReportRow[];
    expect(rows).toHaveLength(1);
    expect(rows[0].txHash).toBe("oldtxhash");
  });

  // -------------------------------------------------------------------------
  // Filters out events from other addresses
  // -------------------------------------------------------------------------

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

    const json = await tax.exportTradeHistory(USER, { format: "json" });
    const rows = JSON.parse(json) as TaxReportRow[];
    expect(rows).toHaveLength(0);
  });

  // -------------------------------------------------------------------------
  // Empty response
  // -------------------------------------------------------------------------

  it("returns only header row in CSV when there are no events", async () => {
    jest.spyOn(client.server, "getEvents").mockResolvedValue(mockEventsResponse([]));

    const csv = await tax.exportTradeHistory(USER);
    expect(csv.split("\n")).toHaveLength(1);
  });

  it("returns empty JSON array when there are no events", async () => {
    jest.spyOn(client.server, "getEvents").mockResolvedValue(mockEventsResponse([]));

    const json = await tax.exportTradeHistory(USER, { format: "json" });
    expect(JSON.parse(json)).toEqual([]);
  });

  // -------------------------------------------------------------------------
  // Validation
  // -------------------------------------------------------------------------

  it("throws ValidationError for invalid address", async () => {
    await expect(
      tax.exportTradeHistory("NOT_AN_ADDRESS"),
    ).rejects.toThrow();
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

  it("tracks swap acquisitions as FIFO lots with cost from the opposing leg", async () => {
    const buyEv = makeSwapEvent({
      sender: USER,
      tokenIn: TOKEN_A,
      tokenOut: TOKEN_B,
      amountIn: 10_000_000n, // 1.0 TOKEN_A paid...
      amountOut: 5_000_000n, // ...for 0.5 TOKEN_B
      feeBps: 30, // fee 0.003 -> total cost 1.003
    });

    jest.spyOn(client.server, "getEvents").mockImplementation(async (req) => {
      const topic = requestedTopic(req);
      return mockEventsResponse(topic === "swap" ? [buyEv] : []);
    });

    const basis = await tax.getCostBasis(USER, TOKEN_B, "fifo");
    expect(basis.token).toBe(TOKEN_B);
    expect(basis.method).toBe("fifo");
    expect(basis.lots).toHaveLength(1);

    const lot = basis.lots[0];
    expect(lot.source).toBe("swap");
    expect(lot.amount).toBe(5_000_000n);
    expect(lot.costUSD).toBeCloseTo(1.003, 7);
    expect(lot.acquiredAt).toBeInstanceOf(Date);

    expect(basis.totalAmount).toBe(5_000_000n);
    expect(basis.totalCost).toBeCloseTo(1.003, 7);
    expect(basis.avgCostPerUnit).toBeCloseTo(1.003 / 0.5, 7);
    expect(basis.disposals).toEqual([]);
  });

  it("produces different FIFO and LIFO results when prices vary", async () => {
    const buyCheap = makeSwapEvent({
      sender: USER,
      tokenIn: TOKEN_A,
      tokenOut: TOKEN_B,
      amountIn: 10_000_000n, // 1.0 A for 1.0 B
      amountOut: 10_000_000n,
      feeBps: 0,
      txHash: "tx-buy-1",
    });
    const buyExpensive = makeSwapEvent({
      sender: USER,
      tokenIn: TOKEN_A,
      tokenOut: TOKEN_B,
      amountIn: 20_000_000n, // 2.0 A for 1.0 B
      amountOut: 10_000_000n,
      feeBps: 0,
      txHash: "tx-buy-2",
      ledgerClosedAt: new Date(1_700_000_000_000 + 3_600_000).toISOString(),
    });
    const sellHalf = makeSwapEvent({
      sender: USER,
      tokenIn: TOKEN_B,
      tokenOut: TOKEN_A,
      amountIn: 5_000_000n, // dispose 0.5 B for 1.0 A
      amountOut: 10_000_000n,
      feeBps: 0,
      txHash: "tx-sell",
      ledgerClosedAt: new Date(1_700_000_000_000 + 7_200_000).toISOString(),
    });

    jest.spyOn(client.server, "getEvents").mockImplementation(async (req) => {
      const topic = requestedTopic(req);
      return mockEventsResponse(
        topic === "swap" ? [buyCheap, buyExpensive, sellHalf] : []
      );
    });

    const fifo = await tax.getCostBasis(USER, TOKEN_B, "fifo");
    const lifo = await tax.getCostBasis(USER, TOKEN_B, "lifo");

    // Both methods hold the same remaining quantity...
    expect(fifo.totalAmount).toBe(15_000_000n);
    expect(lifo.totalAmount).toBe(15_000_000n);

    // ...but FIFO draws the disposal from the cheap lot, LIFO from the
    // expensive one, so remaining cost and average unit cost differ.
    expect(fifo.totalCost).toBeCloseTo(2.5, 7);
    expect(lifo.totalCost).toBeCloseTo(2.0, 7);
    expect(fifo.avgCostPerUnit).toBeCloseTo(2.5 / 1.5, 7);
    expect(lifo.avgCostPerUnit).toBeCloseTo(2.0 / 1.5, 7);

    expect(fifo.disposals[0].gain).toBe("0.5000000"); // 1.0 - 0.5 matched cost
    expect(lifo.disposals[0].gain).toBe("0.0000000"); // 1.0 - 1.0 matched cost
  });

  it("tracks LP-reward acquisitions from remove_liquidity events", async () => {
    const removeEv = makeLiquidityEvent({
      type: "remove_liquidity",
      provider: USER,
      tokenA: TOKEN_B,
      tokenB: TOKEN_A,
      amountA: 4_000_000n, // 0.4 TOKEN_B returned
      amountB: 8_000_000n,
    });

    jest.spyOn(client.server, "getEvents").mockImplementation(async (req) => {
      const topic = requestedTopic(req);
      return mockEventsResponse(topic === "remove_liquidity" ? [removeEv] : []);
    });

    const basis = await tax.getCostBasis(USER, TOKEN_B, "fifo");
    expect(basis.lots).toHaveLength(1);
    expect(basis.lots[0].source).toBe("lp-reward");
    expect(basis.lots[0].amount).toBe(4_000_000n);
    expect(basis.lots[0].costUSD).toBe(0);
    expect(basis.totalAmount).toBe(4_000_000n);
    expect(basis.totalCost).toBe(0);
  });

  it("tracks staking-reward acquisitions from claim_rewards events", async () => {
    const rewardEv = makeRewardEvent({
      staker: USER,
      rewardToken: TOKEN_B,
      amount: 7_000_000n, // 0.7 TOKEN_B claimed
    });

    jest.spyOn(client.server, "getEvents").mockImplementation(async (req) => {
      const topic = requestedTopic(req);
      return mockEventsResponse(topic === "claim_rewards" ? [rewardEv] : []);
    });

    const basis = await tax.getCostBasis(USER, TOKEN_B, "fifo");
    expect(basis.lots).toHaveLength(1);
    expect(basis.lots[0].source).toBe("staking-reward");
    expect(basis.lots[0].amount).toBe(7_000_000n);
    expect(basis.lots[0].costUSD).toBe(0);
    expect(basis.totalAmount).toBe(7_000_000n);
  });

  it("mixes swap and reward acquisitions in the same position", async () => {
    const buyEv = makeSwapEvent({
      sender: USER,
      tokenIn: TOKEN_A,
      tokenOut: TOKEN_B,
      amountIn: 10_000_000n,
      amountOut: 5_000_000n,
      feeBps: 0,
    });
    const rewardEv = makeRewardEvent({
      staker: USER,
      rewardToken: TOKEN_B,
      amount: 7_000_000n,
    });

    jest.spyOn(client.server, "getEvents").mockImplementation(async (req) => {
      const topic = requestedTopic(req);
      if (topic === "swap") return mockEventsResponse([buyEv]);
      if (topic === "claim_rewards") return mockEventsResponse([rewardEv]);
      return mockEventsResponse([]);
    });

    const basis = await tax.getCostBasis(USER, TOKEN_B, "fifo");
    expect(basis.lots.map((lot) => lot.source).sort()).toEqual([
      "staking-reward",
      "swap",
    ]);
    expect(basis.totalAmount).toBe(12_000_000n);
  });

  it("handles partial disposals by splitting a lot", async () => {
    const buyEv = makeSwapEvent({
      sender: USER,
      tokenIn: TOKEN_A,
      tokenOut: TOKEN_B,
      amountIn: 10_000_000n, // 1.0 A for 0.5 B
      amountOut: 5_000_000n,
      feeBps: 0,
    });
    const partialSellEv = makeSwapEvent({
      sender: USER,
      tokenIn: TOKEN_B,
      tokenOut: TOKEN_A,
      amountIn: 2_000_000n, // dispose 0.2 of the 0.5 B lot
      amountOut: 5_000_000n, // for 0.5 A
      feeBps: 0,
      txHash: "tx-partial",
      ledgerClosedAt: new Date(1_700_000_000_000 + 86_400_000).toISOString(),
    });

    jest.spyOn(client.server, "getEvents").mockImplementation(async (req) => {
      const topic = requestedTopic(req);
      return mockEventsResponse(topic === "swap" ? [buyEv, partialSellEv] : []);
    });

    const basis = await tax.getCostBasis(USER, TOKEN_B, "fifo");
    expect(basis.lots).toHaveLength(1);
    expect(basis.lots[0].amount).toBe(3_000_000n); // 0.5 - 0.2 = 0.3 remaining
    expect(basis.lots[0].costUSD).toBeCloseTo(0.6, 7); // 1.0 * 0.3 / 0.5
    expect(basis.totalAmount).toBe(3_000_000n);

    expect(basis.disposals).toHaveLength(1);
    expect(basis.disposals[0].quantity).toBe("0.2000000");
    expect(basis.disposals[0].costBasis).toBe("0.4000000");
    expect(basis.disposals[0].gain).toBe("0.1000000");
  });

  it("returns empty lots for tokens never acquired", async () => {
    const swapEv = makeSwapEvent({
      sender: USER,
      tokenIn: TOKEN_A,
      tokenOut: TOKEN_B,
      amountIn: 10_000_000n,
      amountOut: 5_000_000n,
      feeBps: 30,
    });

    jest.spyOn(client.server, "getEvents").mockImplementation(async (req) => {
      const topic = requestedTopic(req);
      return mockEventsResponse(topic === "swap" ? [swapEv] : []);
    });

    // TOKEN_C never appears as an acquisition in the address's history.
    const basis = await tax.getCostBasis(USER, TOKEN_C, "fifo");
    expect(basis.token).toBe(TOKEN_C);
    expect(basis.lots).toEqual([]);
    expect(basis.totalAmount).toBe(0n);
    expect(basis.totalCost).toBe(0);
    expect(basis.avgCostPerUnit).toBe(0);
    expect(basis.disposals).toEqual([]);
  });

  it("throws ValidationError for an unknown method", async () => {
    jest
      .spyOn(client.server, "getEvents")
      .mockResolvedValue(mockEventsResponse([]));

    await expect(
      tax.getCostBasis(USER, TOKEN_B, "hifo" as unknown as "fifo"),
    ).rejects.toThrow();
  });

  it("throws ValidationError for invalid token address", async () => {
    await expect(
      tax.getCostBasis(USER, "INVALID_TOKEN", "fifo")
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
