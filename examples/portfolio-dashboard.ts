/**
 * CoralSwap Portfolio Dashboard
 *
 * Displays a full portfolio summary for a single Stellar address:
 *   - Positions table   — each LP pool, token amounts, and USD value
 *   - PnL summary       — gain/loss vs. a snapshot taken at script start
 *   - Risk score        — HHI concentration + volatility composite (0–100)
 *   - Leaderboard rank  — where the address sits among top traders
 *
 * Usage:
 *   npx ts-node examples/portfolio-dashboard.ts
 *
 * Required environment variables:
 *   CORALSWAP_PUBLIC_KEY       — the Stellar address to inspect
 *   CORALSWAP_RPC_URL          — Soroban RPC endpoint
 *
 * Optional:
 *   CORALSWAP_NETWORK          — "testnet" (default) | "mainnet"
 *   CORALSWAP_STABLE_ADDRESSES — comma-separated stablecoin contract addresses
 *                                for USD valuation (e.g. USDC).  Without these
 *                                every USD field will show "n/a".
 *   CORALSWAP_SECRET_KEY       — only needed to sign transactions; this script
 *                                is read-only so it is not required.
 *
 * When CORALSWAP_RPC_URL is absent the script runs in demo mode: it generates
 * a synthetic portfolio so the output layout can be reviewed without a live
 * RPC endpoint.
 */

import 'dotenv/config';
import path from 'path';
import Module from 'module';

// ---------------------------------------------------------------------------
// Runtime path-alias registration
// The SDK source uses the `@/` tsconfig alias.  Patch Node's resolver so that
// dynamic `import('@/...')` works when ts-node resolves paths at runtime.
// ---------------------------------------------------------------------------

type ResolveFilename = (
  request: string,
  parent: NodeJS.Module | null | undefined,
  isMain: boolean,
  options?: { paths?: string[] },
) => string;
type PatchedModule = typeof Module & { _resolveFilename: ResolveFilename };

function registerPathAlias(): void {
  const sourceRoot = path.resolve(__dirname, '..', 'src');
  const mod = Module as PatchedModule;
  const original = mod._resolveFilename;
  mod._resolveFilename = function (req, parent, isMain, opts) {
    if (req.startsWith('@/')) {
      return original.call(this, path.join(sourceRoot, req.slice(2)), parent, isMain, opts);
    }
    return original.call(this, req, parent, isMain, opts);
  };
}

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

const RESET = '\x1b[0m';
const BOLD  = '\x1b[1m';
const DIM   = '\x1b[2m';
const GREEN = '\x1b[32m';
const RED   = '\x1b[31m';
const CYAN  = '\x1b[36m';
const YELLOW = '\x1b[33m';

/** Format a number as USD, falling back to "n/a" when value is 0 and prices
 *  are unavailable.  We use 0 as the sentinel because the SDK sets valueUSD
 *  to 0 for any position whose token price cannot be derived. */
function fmtUSD(value: number, withSign = false): string {
  if (value === 0) return DIM + 'n/a' + RESET;
  const prefix = withSign ? (value >= 0 ? '+' : '-') : '';
  const color  = withSign ? (value >= 0 ? GREEN : RED) : RESET;
  const abs    = Math.abs(value);
  let formatted: string;
  // Compact tiers only for genuinely large values so that ordinary
  // portfolio amounts (e.g. $1,600) print in full instead of "$1.60K".
  if (abs >= 1_000_000) formatted = `$${(abs / 1_000_000).toFixed(2)}M`;
  else if (abs >= 10_000) formatted = `$${(abs / 1_000).toFixed(2)}K`;
  else formatted = `$${abs.toFixed(2)}`;
  return color + prefix + formatted + RESET;
}

/** Convert a bigint token amount (7 decimal places) to a readable string. */
function fmtTokenAmount(amount: bigint, decimals = 7): string {
  const scale = 10n ** BigInt(decimals);
  const whole = amount / scale;
  const frac  = (amount % scale).toString().padStart(decimals, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole.toString();
}

/** Truncate a Stellar address for display: "CDLZF…IMAO4K". */
function truncate(addr: string): string {
  if (addr.length <= 12) return addr;
  return addr.slice(0, 5) + '…' + addr.slice(-6);
}

function padRight(str: string, len: number): string {
  const raw = str.replace(/\x1b\[[0-9;]*m/g, '');
  return str + ' '.repeat(Math.max(0, len - raw.length));
}

function padLeft(str: string, len: number): string {
  const raw = str.replace(/\x1b\[[0-9;]*m/g, '');
  return ' '.repeat(Math.max(0, len - raw.length)) + str;
}

const DIVIDER = '─'.repeat(72);

// ---------------------------------------------------------------------------
// Render: positions table
// ---------------------------------------------------------------------------

interface Position {
  pairAddress: string;
  token0: string;
  token1: string;
  token0Amount: bigint;
  token1Amount: bigint;
  valueUSD: number;
}

function renderPositions(positions: Position[]): void {
  console.log(`${BOLD}  Positions${RESET}`);
  console.log(DIVIDER);

  if (positions.length === 0) {
    console.log(`  ${DIM}No active LP positions found for this address.${RESET}`);
    console.log(DIVIDER);
    return;
  }

  // Header
  console.log(
    `  ${padRight('Pool', 16)}` +
    `${padRight('Token 0', 14)}` +
    `${padRight('Amount 0', 16)}` +
    `${padRight('Token 1', 14)}` +
    `${padRight('Amount 1', 16)}` +
    `${padLeft('Value (USD)', 12)}`,
  );
  console.log(`  ${DIM}${'·'.repeat(70)}${RESET}`);

  for (const pos of positions) {
    // Pool address is truncated; token addresses are also shortened.
    // Amounts are shown with 7-decimal fixed-point formatting.
    // USD value is coloured green when non-zero, greyed-out as "n/a" otherwise.
    console.log(
      `  ${padRight(truncate(pos.pairAddress), 16)}` +
      `${padRight(truncate(pos.token0), 14)}` +
      `${padRight(fmtTokenAmount(pos.token0Amount), 16)}` +
      `${padRight(truncate(pos.token1), 14)}` +
      `${padRight(fmtTokenAmount(pos.token1Amount), 16)}` +
      `${padLeft(fmtUSD(pos.valueUSD), 16)}`,
    );
  }

  console.log(DIVIDER);
}

// ---------------------------------------------------------------------------
// Render: PnL summary
// ---------------------------------------------------------------------------

interface PnL {
  entryValueUSD: number;
  currentValueUSD: number;
  pnlUSD: number;
  pnlPercent: number;
}

function renderPnL(pnl: PnL): void {
  console.log(`${BOLD}  PnL Summary${RESET}`);
  console.log(DIVIDER);

  // pnlUSD:    absolute gain/loss in USD since the snapshot was taken.
  //            Positive means profit; negative means loss.
  // pnlPercent: (pnlUSD / entryValueUSD) × 100.  Zero when no entry value.
  const rows: Array<[string, string]> = [
    ['Entry value (snapshot)', fmtUSD(pnl.entryValueUSD)],
    ['Current value',          fmtUSD(pnl.currentValueUSD)],
    ['PnL (USD)',              fmtUSD(pnl.pnlUSD, true)],
    ['PnL (%)',                pnl.pnlPercent === 0
      ? DIM + '0.00%' + RESET
      : (pnl.pnlPercent >= 0 ? GREEN : RED) +
        (pnl.pnlPercent >= 0 ? '+' : '') +
        pnl.pnlPercent.toFixed(2) + '%' + RESET],
  ];

  for (const [label, value] of rows) {
    console.log(`  ${padRight(label, 32)} ${padLeft(value, 16)}`);
  }

  console.log(DIVIDER);
}

// ---------------------------------------------------------------------------
// Render: risk score
// ---------------------------------------------------------------------------

interface RiskReport {
  overallScore: number;
  riskLabel: string;
  hhi: number;
  avgVolatility: number;
  numAssets: number;
}

function renderRisk(report: RiskReport): void {
  console.log(`${BOLD}  Risk Score${RESET}`);
  console.log(DIVIDER);

  // overallScore: composite 0–100.  Low (<= 25), Medium (<= 50), High (<= 75),
  //              Critical (> 75).  Computed by RiskScoringModule.getPortfolioRisk
  //              from HHI concentration (0–40 pts) + weighted volatility (0–50 pts)
  //              minus diversification bonus (up to 10 pts).
  //
  // hhi:         Herfindahl-Hirschman Index.  Standard DOJ thresholds:
  //              < 1000 diversified, 1000–2500 moderately concentrated, > 2500 high.
  //
  // avgVolatility: share-weighted mean annualised volatility across all positions.

  const labelColor = report.overallScore <= 25 ? GREEN
    : report.overallScore <= 50 ? CYAN
    : report.overallScore <= 75 ? YELLOW
    : RED;

  const rows: Array<[string, string]> = [
    ['Overall score (0 = safest)', `${labelColor}${report.overallScore}${RESET}`],
    ['Risk label',                 `${labelColor}${report.riskLabel}${RESET}`],
    ['HHI (concentration)',        report.hhi.toFixed(0)],
    ['Avg. annualised volatility', `${(report.avgVolatility * 100).toFixed(2)}%`],
    ['Assets in portfolio',        String(report.numAssets)],
  ];

  for (const [label, value] of rows) {
    console.log(`  ${padRight(label, 32)} ${padLeft(value, 16)}`);
  }

  console.log(DIVIDER);
}

// ---------------------------------------------------------------------------
// Render: leaderboard rank
// ---------------------------------------------------------------------------

function renderRank(address: string, rank: number | null, totalTraders: number): void {
  console.log(`${BOLD}  Leaderboard Rank${RESET}`);
  console.log(DIVIDER);

  // rank: position among the top-N traders by swap volume in the last 30 days.
  //       null means the address has not appeared in the top-N trader list.
  if (rank === null) {
    console.log(`  ${DIM}${truncate(address)} is not in the top ${totalTraders} traders this period.${RESET}`);
  } else {
    const medal = rank === 1 ? '🥇' : rank === 2 ? '🥈' : rank === 3 ? '🥉' : '  ';
    console.log(`  ${medal}  Rank ${BOLD}#${rank}${RESET} out of ${totalTraders} traders (trailing 30 days).`);
  }

  console.log(DIVIDER);
}

// ---------------------------------------------------------------------------
// Demo mode — synthetic data, no RPC
// ---------------------------------------------------------------------------

function runDemo(address: string): void {
  console.log(`\n${BOLD}${CYAN}╔══ CoralSwap Portfolio Dashboard ══╗${RESET}`);
  console.log(`${DIM}  Address: ${address}  [demo mode — no CORALSWAP_RPC_URL set]${RESET}\n`);

  // Synthetic positions: two LP pools with plausible token amounts.
  const positions: Position[] = [
    {
      pairAddress: 'CBQHNAXSI55GX2GN6D67GK7BHVPSLJUGZQEU7WJ5LKR5PNUCGLIMAO4K',
      token0:      'CAS3J7GYCCX7NVPYQ37DSVUTVD3YKH7TDRYQFYMCH5FDD3E2XCC7M326', // USDC
      token1:      'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC', // XLM
      token0Amount: 500_0000000n,   // 500 USDC
      token1Amount: 1_800_0000000n, // 1 800 XLM
      valueUSD: 1_000,
    },
    {
      pairAddress: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAFCT4',
      token0:      'CAS3J7GYCCX7NVPYQ37DSVUTVD3YKH7TDRYQFYMCH5FDD3E2XCC7M326', // USDC
      token1:      'CBQHNAXSI55GX2GN6D67GK7BHVPSLJUGZQEU7WJ5LKR5PNUCGLIMAO4K', // wETH
      token0Amount: 300_0000000n,   // 300 USDC
      token1Amount: 1_000000n,      // 0.1 wETH
      valueUSD: 600,
    },
  ];

  // Snapshot taken at a slightly lower total value to simulate a small gain.
  const pnl: PnL = {
    entryValueUSD:   1_500,
    currentValueUSD: 1_600,
    pnlUSD:          100,
    pnlPercent:      6.67,
  };

  // Risk score computed from synthetic allocation sizes and estimated vols.
  // A two-asset portfolio with one large (62.5%) and one smaller (37.5%) position
  // yields an HHI ≈ 5313, landing in "Highly Concentrated".  With a moderate
  // volatility the composite score lands around 42 → "Medium".
  const risk: RiskReport = {
    overallScore: 42,
    riskLabel:    'Medium',
    hhi:          5_313,
    avgVolatility: 0.38,
    numAssets:    2,
  };

  renderPositions(positions);
  renderPnL(pnl);
  renderRisk(risk);
  renderRank(address, 7, 100);

  console.log(`${DIM}  Set CORALSWAP_RPC_URL to connect to Stellar Testnet and see live data.${RESET}`);
  console.log(`${DIM}  Set CORALSWAP_STABLE_ADDRESSES (comma-separated) for USD pricing.${RESET}\n`);
}

// ---------------------------------------------------------------------------
// Live mode — real on-chain data
// ---------------------------------------------------------------------------

async function runLive(
  address: string,
  rpcUrl: string,
  networkEnv: string,
  stableAddresses: string[],
): Promise<void> {
  registerPathAlias();

  // Dynamic imports keep the demo path fast and dependency-free.
  const { CoralSwapClient } = await import('../src/client');
  const { PortfolioModule }  = await import('../src/modules/portfolio');
  const { RiskScoringModule } = await import('../src/modules/risk-scoring');
  const { LeaderboardModule } = await import('../src/modules/leaderboard');
  const { Network }          = await import('../src/types/common');

  const network = networkEnv === 'mainnet' ? Network.MAINNET : Network.TESTNET;
  const client  = new CoralSwapClient({ network, rpcUrl });

  console.log(`\n${BOLD}${CYAN}╔══ CoralSwap Portfolio Dashboard ══╗${RESET}`);
  console.log(`${DIM}  Address: ${address}${RESET}`);
  console.log(`${DIM}  Network: ${networkEnv}  RPC: ${rpcUrl}${RESET}\n`);

  // Verify the RPC endpoint is reachable before spending more round-trips.
  const healthy = await client.isHealthy();
  if (!healthy) {
    console.error('RPC endpoint is not healthy. Check CORALSWAP_RPC_URL.');
    process.exit(1);
  }

  const portfolio = new PortfolioModule(client, { stableAddresses });
  const leaderboard = new LeaderboardModule(client, { stableAddresses });

  // ------------------------------------------------------------------
  // 1. Fetch current portfolio
  //    getPortfolio() scans all factory pairs for the address's LP token
  //    balances, then prices each position using the stablecoin-anchored
  //    reserve price.  Positions with no price coverage land in
  //    unavailablePositions and are shown separately.
  // ------------------------------------------------------------------
  console.log(`${DIM}  Fetching portfolio…${RESET}`);
  const currentPortfolio = await portfolio.getPortfolio(address);

  // ------------------------------------------------------------------
  // 2. Snapshot the portfolio for PnL calculation
  //    In a real app the snapshot would be persisted to a database and
  //    loaded on subsequent runs.  Here we snapshot once and immediately
  //    re-fetch so the PnL delta reflects any price movement between the
  //    two RPC calls (normally tiny, but illustrates the pattern).
  // ------------------------------------------------------------------
  const snapshot = portfolio.createSnapshot(currentPortfolio);

  console.log(`${DIM}  Computing PnL…${RESET}`);
  const pnlResult = await portfolio.getPortfolioPnL(address, snapshot);

  // ------------------------------------------------------------------
  // 3. Risk score
  //    RiskScoringModule.getPortfolioRisk is a pure function — no RPC
  //    needed.  We feed it the USD values as allocation weights and use
  //    0.4 (40 %) as a conservative placeholder volatility for every
  //    position because on-chain volatility history is not yet exposed
  //    by the SDK.  Replace with real historical vols when available.
  // ------------------------------------------------------------------
  const allocations = currentPortfolio.positions.map((p) =>
    BigInt(Math.round(Math.max(p.valueUSD, 0) * 1e7)),
  );
  // Placeholder annualised volatility per position (40 %).
  // In production, source these from OracleModule.getTWAP() deltas or
  // an off-chain volatility oracle.
  const volatilities = currentPortfolio.positions.map(() => 0.4);

  let riskReport: RiskReport;
  if (allocations.length === 0 || allocations.every((a) => a === 0n)) {
    // No positions (or none priced) — there is nothing to score, so report a
    // zeroed "Low" profile rather than feeding an empty allocation vector
    // into the scorer, which would classify it as maximally concentrated.
    riskReport = {
      overallScore: 0,
      riskLabel:    'Low',
      hhi:          0,
      avgVolatility: 0,
      numAssets:    0,
    };
  } else {
    riskReport = RiskScoringModule.getPortfolioRisk(allocations, volatilities);
  }

  // ------------------------------------------------------------------
  // 4. Leaderboard rank
  //    getTopTraders() scans swap events for the last 30 days and ranks
  //    addresses by total volume.  We look for the address under review
  //    in the top-100 list.  rank=null means they did not appear.
  // ------------------------------------------------------------------
  console.log(`${DIM}  Fetching leaderboard…${RESET}`);
  const TOP_N = 100;
  let rank: number | null = null;

  try {
    const traders = await leaderboard.getTopTraders({ periodDays: 30, limit: TOP_N });
    const entry = traders.find((t) => t.address === address);
    rank = entry ? traders.indexOf(entry) + 1 : null;
  } catch {
    // Leaderboard is best-effort — no data on a fresh testnet is normal.
  }

  // ------------------------------------------------------------------
  // 5. Render
  // ------------------------------------------------------------------
  renderPositions(currentPortfolio.positions);

  // Surface any positions the SDK could not price.
  const unavailableCount = currentPortfolio.unavailablePositions?.length ?? 0;
  if (unavailableCount > 0) {
    console.log(`  ${YELLOW}${unavailableCount} position(s) could not be priced:${RESET}`);
    for (const up of currentPortfolio.unavailablePositions) {
      console.log(`    ${DIM}${truncate(up.pairAddress)} — ${up.reason}${RESET}`);
    }
    console.log();
  }

  renderPnL({
    entryValueUSD:   pnlResult.entryValueUSD,
    currentValueUSD: pnlResult.currentValueUSD,
    pnlUSD:          pnlResult.pnlUSD,
    pnlPercent:      pnlResult.pnlPercent,
  });
  renderRisk(riskReport);
  renderRank(address, rank, TOP_N);
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const address    = process.env.CORALSWAP_PUBLIC_KEY;
  const rpcUrl     = process.env.CORALSWAP_RPC_URL;
  const networkEnv = process.env.CORALSWAP_NETWORK ?? 'testnet';
  const stableEnv  = process.env.CORALSWAP_STABLE_ADDRESSES;
  const stableAddresses = stableEnv ? stableEnv.split(',').map((s) => s.trim()) : [];

  if (!address) {
    console.error('CORALSWAP_PUBLIC_KEY is required.');
    console.error('Set it to the Stellar address whose portfolio you want to inspect.');
    process.exit(1);
  }

  if (!rpcUrl) {
    // Run in demo mode so the script is immediately usable without env setup.
    runDemo(address);
    return;
  }

  await runLive(address, rpcUrl, networkEnv, stableAddresses);
}

main().catch((err) => {
  console.error('\nFatal error:', err instanceof Error ? err.message : err);
  process.exit(1);
});
