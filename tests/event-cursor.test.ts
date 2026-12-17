import { EventCursor, buildTopicMatchers, encodeEventTopic } from "../src/utils/event-cursor";
import { xdr, SorobanRpc } from "@stellar/stellar-sdk";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type GetEventsCall = SorobanRpc.Server.GetEventsRequest;

function makeServer(pages: SorobanRpc.Api.GetEventsResponse[]): {
  server: SorobanRpc.Server;
  calls: GetEventsCall[];
} {
  const calls: GetEventsCall[] = [];
  let call = 0;
  const server = {
    getEvents: async (request: GetEventsCall) => {
      calls.push(request);
      const page = pages[Math.min(call, pages.length - 1)];
      call += 1;
      return page;
    },
  } as unknown as SorobanRpc.Server;
  return { server, calls };
}

/** Minimal decoded EventResponse with a stable paging token. */
function makeEvent(ledger: number, token = `pt-${ledger}`): unknown {
  return {
    id: `id-${ledger}`,
    type: "contract",
    ledger,
    ledgerClosedAt: new Date(ledger * 5000).toISOString(),
    pagingToken: token,
    inSuccessfulContractCall: true,
    txHash: `tx-${ledger}`,
    contractId: "",
    topic: [],
    value: xdr.ScVal.scvVoid(),
  };
}

function page(events: unknown[]): SorobanRpc.Api.GetEventsResponse {
  return {
    latestLedger: 1000,
    events: events as unknown as SorobanRpc.Api.EventResponse[],
  };
}

const symbolBase64 = (name: string) =>
  xdr.ScVal.scvSymbol(name).toXDR("base64");

// ---------------------------------------------------------------------------
// Topic encoding
// ---------------------------------------------------------------------------

describe("EventCursor topic encoding", () => {
  it("encodes topic names as base64 ScVal symbol XDR", () => {
    const encoded = encodeEventTopic("swap");
    expect(encoded).toBe(symbolBase64("swap"));

    // Round-trips back to the symbol the contract emitted.
    const decoded = xdr.ScVal.fromXDR(encoded, "base64");
    expect(decoded.sym().toString()).toBe("swap");
  });

  it("passes the RPC wildcard through untouched", () => {
    expect(encodeEventTopic("*")).toBe("*");
  });

  it("builds one matcher per requested topic", () => {
    const matchers = buildTopicMatchers(["swap", "add_liquidity"]);
    expect(matchers).toEqual([
      [symbolBase64("swap")],
      [symbolBase64("add_liquidity")],
    ]);
  });
});

// ---------------------------------------------------------------------------
// Pagination
// ---------------------------------------------------------------------------

describe("EventCursor.fetchAll()", () => {
  it("follows the pagingToken cursor until a short page", async () => {
    const fullPage = page(Array.from({ length: 3 }, (_, i) => makeEvent(100 + i)));
    const shortPage = page([makeEvent(103)]);
    const { server, calls } = makeServer([fullPage, shortPage]);

    const cursor = new EventCursor({
      server,
      startLedger: 90,
      pageSize: 3,
    });

    const events = await cursor.fetchAll();
    expect(events).toHaveLength(4);
    expect(calls).toHaveLength(2);

    // First request anchors on startLedger with base64 topic matchers.
    expect(calls[0].startLedger).toBe(90);
    expect(calls[0].cursor).toBeUndefined();
    expect(calls[0].limit).toBe(3);

    // Second request pages by cursor without repeating startLedger.
    expect(calls[1].cursor).toBe("pt-102");
    expect(calls[1].startLedger).toBeUndefined();
  });

  it("stops after the first page when it is not full", async () => {
    const { server, calls } = makeServer([page([makeEvent(10), makeEvent(11)])]);

    const events = await new EventCursor({
      server,
      startLedger: 5,
      pageSize: 200,
    }).fetchAll();

    expect(events).toHaveLength(2);
    expect(calls).toHaveLength(1);
  });

  it("stops paging at an empty page", async () => {
    const fullPage = page(Array.from({ length: 2 }, (_, i) => makeEvent(20 + i)));
    const { server, calls } = makeServer([fullPage, page([])]);

    const events = await new EventCursor({
      server,
      startLedger: 10,
      pageSize: 2,
    }).fetchAll();

    expect(events).toHaveLength(2);
    expect(calls).toHaveLength(2);
  });

  it("tolerates a response with no events array", async () => {
    const { server } = makeServer([
      { latestLedger: 1 } as unknown as SorobanRpc.Api.GetEventsResponse,
    ]);

    const events = await new EventCursor({ server, startLedger: 1 }).fetchAll();
    expect(events).toEqual([]);
  });

  // -------------------------------------------------------------------------
  // Ledger bounds
  // -------------------------------------------------------------------------

  it("drops events beyond endLedger and stops paging there", async () => {
    const fullPage = page([makeEvent(40), makeEvent(41), makeEvent(42)]);
    const { server, calls } = makeServer([fullPage]);

    const events = await new EventCursor({
      server,
      startLedger: 30,
      endLedger: 41,
      pageSize: 3,
    }).fetchAll();

    expect(events.map((e) => e.ledger)).toEqual([40, 41]);
    expect(calls).toHaveLength(1);
  });

  it("de-duplicates events replayed across pages", async () => {
    const replayed = makeEvent(50);
    const { server } = makeServer([page([replayed]), page([replayed])]);

    const events = await new EventCursor({
      server,
      startLedger: 45,
      pageSize: 1,
    }).fetchAll();

    expect(events).toHaveLength(1);
  });

  it("caps collection at maxEvents", async () => {
    const fullPage = page([makeEvent(60), makeEvent(61), makeEvent(62)]);
    const { server, calls } = makeServer([fullPage]);

    const events = await new EventCursor({
      server,
      startLedger: 55,
      pageSize: 3,
      maxEvents: 2,
    }).fetchAll();

    expect(events).toHaveLength(2);
    expect(calls).toHaveLength(1);
  });

  // -------------------------------------------------------------------------
  // Filters and validation
  // -------------------------------------------------------------------------

  it("sends contract filters with encoded topics and contract ids", async () => {
    const { server, calls } = makeServer([page([])]);

    await new EventCursor({
      server,
      startLedger: 7,
      topics: ["swap"],
      contractIds: ["CABC"],
    }).fetchAll();

    expect(calls[0].filters).toEqual([
      {
        type: "contract",
        contractIds: ["CABC"],
        topics: [[symbolBase64("swap")]],
      },
    ]);
  });

  it("omits topics matchers when no topics are requested", async () => {
    const { server, calls } = makeServer([page([])]);

    await new EventCursor({ server, startLedger: 7, contractIds: [] }).fetchAll();

    expect(calls[0].filters?.[0]?.topics).toEqual([]);
  });

  it("rejects an invalid ledger window", () => {
    const { server } = makeServer([page([])]);

    expect(() => new EventCursor({ server, startLedger: -1 })).toThrow();
    expect(
      () => new EventCursor({ server, startLedger: 10, endLedger: 9 }),
    ).toThrow();
    expect(
      () => new EventCursor({ server: undefined as unknown as SorobanRpc.Server, startLedger: 1 }),
    ).toThrow();
  });

  it("clamps an unreasonable page size into the RPC limit", async () => {
    const { server, calls } = makeServer([page([])]);

    await new EventCursor({ server, startLedger: 1, pageSize: 100000 }).fetchAll();
    expect(calls[0].limit).toBe(10000);

    await new EventCursor({ server, startLedger: 1, pageSize: 0 }).fetchAll();
    expect(calls[1].limit).toBe(200);
  });
});
