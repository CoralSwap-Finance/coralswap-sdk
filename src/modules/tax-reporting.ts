import { CoralSwapClient } from "@/client";
import { fromSorobanAmount } from "@/utils/amounts";
import { validateAddress } from "@/utils/validation";
import { EventCursor } from "@/utils/event-cursor";
import { parseRpcContractEvent } from "@/utils/events";
import { CoralSwapEvent } from "@/types/events";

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
  /**
   * Events fetched per `getEvents` page. Defaults to 200; only adjust when
   * profiling RPC round trips.
   */
  pageSize?: number;
  /**
   * Upper ledger bound of the export window. Defaults to the current ledger;
   * primarily useful for deterministic tests and re-exports.
   */
  toLedger?: number;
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

/** Default ledger history window when no date range is provided. */
const DEFAULT_HISTORY_WINDOW = 17280; // ~1 day of ledgers

/** Topics that map to reportable trades. */
const REPORTABLE_TOPICS = ["swap", "add_liquidity", "remove_liquidity"] as const;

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
 * Event fetching goes through the shared {@link EventCursor} utility, which
 * encodes topic filters as base64 ScVal XDR and follows RPC pagination; the
 * payloads themselves are decoded by the shared `parseRpcContractEvent`
 * helper used by all history readers.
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
   * @param options - Export format, date range and paging options
   * @returns CSV string or JSON string depending on `options.format`
   */
  async exportTradeHistory(
    address: string,
    options: ExportOptions = {},
  ): Promise<string> {
    validateAddress(address, "address");

    const {
      format = "csv",
      fromDate,
      toDate,
      timezone = "UTC",
      pageSize,
      toLedger,
    } = options;

    const currentLedger =
      toLedger ?? (await this.client.getCurrentLedger());
    const startLedger = Math.max(0, currentLedger - DEFAULT_HISTORY_WINDOW);

    const cursor = new EventCursor({
      server: this.client.server,
      startLedger,
      endLedger: currentLedger,
      topics: [...REPORTABLE_TOPICS],
      pageSize,
    });
    const events = await cursor.fetchAll();

    const rows: TaxReportRow[] = [];
    for (const rawEvent of events) {
      const parsed = parseRpcContractEvent(rawEvent);
      if (!parsed) continue;

      const entry = this.toReportRow(parsed);
      if (!entry || entry.owner !== address) continue;

      rows.push(entry.row);
    }

    rows.sort((a, b) => a.date.localeCompare(b.date));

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

  /**
   * Map a parsed on-chain event to a report row plus the address whose trade
   * it was (swap sender or liquidity provider), or null when the event type
   * is not reportable.
   */
  private toReportRow(
    event: CoralSwapEvent,
  ): { owner: string; row: TaxReportRow } | null {
    const date = new Date(event.timestamp * 1000).toISOString();

    if (event.type === "swap") {
      const feeAmount = (event.amountIn * BigInt(event.feeBps)) / 10000n;
      return {
        owner: event.sender,
        row: {
          date,
          type: "swap",
          tokenIn: event.tokenIn,
          amountIn: fromSorobanAmount(event.amountIn, TOKEN_DECIMALS),
          tokenOut: event.tokenOut,
          amountOut: fromSorobanAmount(event.amountOut, TOKEN_DECIMALS),
          fee: fromSorobanAmount(feeAmount, TOKEN_DECIMALS),
          usdValue: "0.00",
          txHash: event.txHash,
        },
      };
    }

    if (event.type === "add_liquidity" || event.type === "remove_liquidity") {
      return {
        owner: event.provider,
        row: {
          date,
          type: event.type,
          tokenIn: event.tokenA,
          amountIn: fromSorobanAmount(event.amountA, TOKEN_DECIMALS),
          tokenOut: event.tokenB,
          amountOut: fromSorobanAmount(event.amountB, TOKEN_DECIMALS),
          fee: "0.0000000",
          usdValue: "0.00",
          txHash: event.txHash,
        },
      };
    }

    return null;
  }
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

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
