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
import { xdr } from "@stellar/stellar-sdk";
import EventCursor, {
  decodeEventTopic,
  MIN_START_LEDGER,
  MAX_EVENT_LIMIT,
} from "../src/utils/event-cursor";
import { ValidationError } from "../src/errors";

describe("EventCursor", () => {
  it("anchors initial cursor via getLatestLedger and uses defaultWindow", async () => {
    const server: any = {
      getLatestLedger: jest.fn().mockResolvedValue({ sequence: 2000 }),
      getEvents: jest.fn().mockResolvedValue({ events: [], latestLedger: 2000 }),
    };

    const cursor = new EventCursor(server);
    await cursor.scan();

    // anchored to 2000 - 1000
    expect(server.getLatestLedger).toHaveBeenCalled();
    expect(server.getEvents).toHaveBeenCalled();
    const req = server.getEvents.mock.calls[0][0];
    expect(req.startLedger).toBe(1000);
  });

  it("encodes topic filters as base64 XDR ScVal, not raw strings", async () => {
    let captured: any = null;
    const server: any = {
      getLatestLedger: jest.fn().mockResolvedValue({ sequence: 2000 }),
      getEvents: jest.fn().mockImplementation(async (req: any) => {
        captured = req;
        return { events: [], latestLedger: 2000 };
      }),
    };

    const cursor = new EventCursor(server);
    await cursor.scan({ topics: ["swap"] });

    expect(captured).not.toBeNull();
    const topicEntry = captured.filters[0].topics[0][0];
    const expected = xdr.ScVal.scvSymbol("swap").toXdr("base64");
    expect(topicEntry).toBe(expected);
    expect(topicEntry).not.toBe("swap");
  });

  it("paginates when responses are full and aggregates results", async () => {
    const eventsPage1 = [
      { ledger: 1, txHash: 'a' },
      { ledger: 2, txHash: 'b' },
      { ledger: 3, txHash: 'c' },
    ];
    const eventsPage2 = [
      { ledger: 4, txHash: 'd' },
      { ledger: 5, txHash: 'e' },
    ];

    let call = 0;
    const server: any = {
      getLatestLedger: jest.fn().mockResolvedValue({ sequence: 500 }),
      getEvents: jest.fn().mockImplementation(async (req: any) => {
        call += 1;
        if (call === 1) return { events: eventsPage1, latestLedger: 5 };
        return { events: eventsPage2, latestLedger: 5 };
      }),
    };

    const cursor = new EventCursor(server);
    const all = await cursor.scan({ fromLedger: 1, limit: 3 });

    expect(server.getEvents).toHaveBeenCalledTimes(2);
    expect(all.map((e: any) => e.txHash)).toEqual(['a','b','c','d','e']);
  });

  it("exposes pageInfo metadata and a truncated flag when a page hits the cap", async () => {
    const eventsPage1 = [
      { ledger: 1, txHash: 'a' },
      { ledger: 2, txHash: 'b' },
      { ledger: 3, txHash: 'c' },
    ];

    const server: any = {
      getLatestLedger: jest.fn().mockResolvedValue({ sequence: 500 }),
      getEvents: jest.fn().mockImplementation(async (req: any) => {
        if (req.startLedger === 1) {
          return {
            events: eventsPage1,
            latestLedger: 3,
            cursor: 'next-page',
          };
        }
        return { events: [], latestLedger: 3, cursor: 'final-page' };
      }),
    };

    const cursor = new EventCursor(server);
    const all = await cursor.scan({ fromLedger: 1, limit: 3 });

    expect(all.truncated).toBe(true);
    expect(all.pageInfo).toMatchObject({
      startLedger: 1,
      endLedger: 3,
      limit: 3,
      hasMore: true,
      nextCursor: 'next-page',
    });
  });

  // ---------------------------------------------------------------------------
  // limit validation
  // ---------------------------------------------------------------------------
  describe("limit validation", () => {
    let server: any;
    beforeEach(() => {
      server = {
        getLatestLedger: jest.fn().mockResolvedValue({ sequence: 2000 }),
        getEvents: jest.fn().mockResolvedValue({ events: [], latestLedger: 2000 }),
      };
    });

    it.each([0, -1, -100])("rejects limit=%i (non-positive)", async (bad) => {
      const cursor = new EventCursor(server);
      await expect(cursor.scan({ limit: bad })).rejects.toThrow(ValidationError);
    });

    it("rejects a decimal limit", async () => {
      const cursor = new EventCursor(server);
      await expect(cursor.scan({ limit: 1.5 })).rejects.toThrow(ValidationError);
    });

    it("rejects a limit above MAX_EVENT_LIMIT", async () => {
      const cursor = new EventCursor(server);
      await expect(cursor.scan({ limit: MAX_EVENT_LIMIT + 1 })).rejects.toThrow(ValidationError);
    });

    it("accepts limit=1 and limit=MAX_EVENT_LIMIT without throwing", async () => {
      const cursor = new EventCursor(server);
      await expect(cursor.scan({ limit: 1 })).resolves.not.toThrow();
      cursor.reset();
      await expect(cursor.scan({ limit: MAX_EVENT_LIMIT })).resolves.not.toThrow();
    });
  });

  // ---------------------------------------------------------------------------
  // Ledger anchoring floor (#437)
  // ---------------------------------------------------------------------------
  it("clamps the anchored cursor to ledger 1, never 0", async () => {
    const server: any = {
      // Chain head is younger than the default 1000-ledger window, so
      // `sequence - defaultWindow` is negative.
      getLatestLedger: jest.fn().mockResolvedValue({ sequence: 400 }),
      getEvents: jest.fn().mockResolvedValue({ events: [], latestLedger: 400 }),
    };

    const cursor = new EventCursor(server);
    await cursor.scan();

    const req = server.getEvents.mock.calls[0][0];
    expect(req.startLedger).toBe(MIN_START_LEDGER);
    expect(req.startLedger).toBeGreaterThan(0);
  });

  // ---------------------------------------------------------------------------
  // Response topic decoding (#437)
  // ---------------------------------------------------------------------------
  describe("decodeEventTopic", () => {
    it("decodes a parsed ScVal symbol topic", () => {
      expect(decodeEventTopic(xdr.ScVal.scvSymbol("swap"))).toBe("swap");
    });

    it("decodes a base64 XDR topic as returned over raw JSON-RPC", () => {
      const encoded = xdr.ScVal.scvSymbol("add_liquidity").toXdr("base64");
      expect(decodeEventTopic(encoded)).toBe("add_liquidity");
    });

    it("decodes scvString topics as well as symbols", () => {
      expect(decodeEventTopic(xdr.ScVal.scvString("transfer"))).toBe("transfer");
    });

    // The whole point of the audit: a fixture that hands back a bare string
    // must not compare equal to the symbol it is imitating, otherwise mocks
    // silently hide the raw-string topic bug in the module under test.
    it("refuses a bare unencoded string", () => {
      expect(decodeEventTopic("swap")).toBe("");
    });

    it("returns an empty string for missing or non-topic values", () => {
      expect(decodeEventTopic(undefined)).toBe("");
      expect(decodeEventTopic(null)).toBe("");
      expect(decodeEventTopic(xdr.ScVal.scvU32(7))).toBe("");
    });
  });
});
