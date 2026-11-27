/**
 * @coralswap/sdk -- TypeScript SDK for CoralSwap Protocol
 *
 * Contract-first AMM SDK for Stellar/Soroban.
 * Interacts directly with on-chain Soroban contracts without
 * intermediary APIs, using auto-generated contract bindings.
 *
 * @example
 * ```ts
 * import { CoralSwapClient, Network, TradeType } from '@coralswap/sdk';
 *
 * const client = new CoralSwapClient({
 *   network: Network.TESTNET,
 *   secretKey: 'S...',
 * });
 *
 * const swap = client.swap();
 * const quote = await swap.getQuote({
 *   tokenIn: 'CDLZ...',
 *   tokenOut: 'CBQH...',
 *   amount: 1000000n,
 *   tradeType: TradeType.EXACT_IN,
 * });
 * ```
 *
 * @packageDocumentation
 */

// Core client
export { CoralSwapClient } from "@/client";
export { KeypairSigner, assertSignerNetwork } from "@/utils/signer";

// Configuration
export {
  CoralSwapConfig,
  NetworkConfig,
  NETWORK_CONFIGS,
  TESTNET_NETWORK,
  MAINNET_NETWORK,
  STAGING_NETWORK,
  DEFAULTS,
  DEFAULT_SLIPPAGE,
  PRECISION,
} from "@/config";

// Type exports
export * from "@/types";
export type { Logger, Signer } from "@/types/common";
export type { FeeEstimates } from "@/types/fee-estimates";

// Contract clients
export {
  FactoryClient,
  PairClient,
  RouterClient,
  LPTokenClient,
  encodeFlashLoanData,
  decodeFlashLoanData,
  calculateRepayment,
  validateFeeFloor,
  verifyReserveConservation,
} from "@/contracts";
export type {
  PairReserves,
  ReserveConservationOptions,
  ReserveConservationResult,
} from "@/contracts";

// Feature modules
export {
  SwapModule,
  LiquidityModule,
  FlashLoanModule,
  FeeModule,
  OracleModule,
  PortfolioModule,
  RiskMetricsModule,
  RiskScoringModule,
  RiskLabel,
  TokenListModule,
  FactoryModule,
  RouterModule,
  TreasuryModule,
  AlertsModule,
  AlertModule,
  WebhookModule,
  MonitoringModule,
  StopLossModule,
  LeaderboardModule,
  HealthCheckModule,
  TaxReportingModule,
  GovernanceModule,
  DCAModule,
  LimitOrderModule,
  SquidModule,
  BlendModule,
} from "@/modules";
export type { OptimalPath } from "@/modules/router";
export type { TWAPObservation, TWAPResult, TraderRanking, GetTopTradersOptions, PortfolioModuleOptions } from "@/modules";
export { MIN_TWAP_WINDOW_SECONDS, MAX_OBSERVATIONS } from "@/modules";
export type { TreasuryModuleOptions, LeaderboardEntry, LeaderboardOptions } from "@/modules";
export type { ConcentrationRiskReport, PortfolioRiskReport } from "@/modules/risk-scoring";

// Utilities
export {
  toSorobanAmount,
  parseTokenAmount,
  fromSorobanAmount,
  formatAmount,
  formatLargeNumber,
  toBps,
  applyBps,
  percentDiff,
  safeMul,
  safeDiv,
  minBigInt,
  maxBigInt,
  isValidPublicKey,
  isValidContractId,
  isValidAddress,
  isNativeToken,
  getNativeAssetContractAddress,
  resolveTokenIdentifier,
  sortTokens,
  truncateAddress,
  toScAddress,
  getPairAddress,
  isSimulationSuccess,
  getSimulationReturnValue,
  getResourceEstimate,
  exceedsBudget,
  decodeDiagnosticEvents,
  buildSimulationResult,
  estimateGas,
  parseStroops,
  formatStroopsAsXLM,
  withRetry,
  isRetryable,
  sleep,
  getTransactionStatus,
  shouldRetrySubmission,
  validateAddress,
  validatePositiveAmount,
  validateNonNegativeAmount,
  validateSlippage,
  validateDistinctTokens,
  isValidPath,
  getRpcUrlScheme,
  isSecureRpcUrl,
  isCleartextRpcAllowed,
  validateRpcUrls,
  EventParser,
  EVENT_TOPICS,
  decodeEvents,
  decodeEventsFromXdr,
  EventCursor,
  TypedEventCursor,
  decodeEventTopic,
  MIN_START_LEDGER,
  batchCall,
  batchCallSequential,
  batchRequest,
  batchRequestOrThrow,
  DEFAULT_BATCH_CONCURRENCY,
  ConnectionPool,
  ledgerToApproxTime,
  LEDGER_CLOSE_INTERVAL_SECONDS,
  decodeI128Strict,
  TOKEN_DECIMALS,
  PRICE_SCALE,
  BPS_DENOMINATOR,
  CONVERSION_SCALE,
  SCALE,
  DecimalsResolver,
  DEFAULT_DECIMALS_CACHE_CAPACITY,
  TTL_DISABLED,
} from './utils';

export type {
  RetryConfig,
  SimulationResult,
  SimulationResourceEstimate,
  WaitNextLedgerOptions,
  LedgerHead,
  DecodeEventsOptions,
  SimulateFn,
  BatchRequestOptions,
  BatchResult,
  TransactionStatus,
  RetryDecision,
  EventCursorOptions,
  TypedEventScanParams,
  PageInfo,
  ScanResult,
  DecimalsResolverOptions,
} from "./utils";

// Schema validation
export { validateWithSchema, OrderBookAddressSchema, TradeFilterSchema } from "@/schemas";

// Errors
export {
  CoralSwapSDKError,
  NetworkError,
  RpcError,
  SimulationError,
  TransactionError,
  DeadlineError,
  SlippageError,
  InsufficientLiquidityError,
  PairNotFoundError,
  ValidationError,
  FlashLoanError,
  FlashLoanFailedError,
  CrossChainError,
  CircuitBreakerError,
  SignerError,
  MissingPriceFeedError,
  NotConfiguredError,
  AddressNotFoundError,
  PortfolioCalculationError,
  WebhookError,
  WebhookDisabledError,
  mapError,
} from "@/errors";

export { TransactionComposer } from "./transaction-composer";
