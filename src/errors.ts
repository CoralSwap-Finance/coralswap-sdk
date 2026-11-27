/**
 * Typed error hierarchy for CoralSwap SDK.
 *
 * All errors extend CoralSwapSDKError and carry a machine-readable
 * error code for programmatic handling plus human-readable messages.
 */

import { ErrorParser } from "./errors/parser";

/**
 * Base error class for all SDK errors.
 */
export class CoralSwapSDKError extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "CoralSwapSDKError";
    this.code = code;
    this.details = details;
    Object.setPrototypeOf(this, new.target.prototype);
  }

  toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      details: this.details,
    };
  }
}

/**
 * Defines the recommended retry behavior for an error.
 */
export type RetryPolicy = "retry-with-backoff" | "fail-fast" | "none";

/**
 * Single source of truth for SDK error mapping.
 * Documents the taxonomy mapping Class -> Code -> RetryPolicy.
 */
export const ERROR_TAXONOMY: Array<{ class: string; code: string; retryPolicy: RetryPolicy }> = [
  { class: "NetworkError", code: "NETWORK_ERROR", retryPolicy: "retry-with-backoff" },
  { class: "RpcError", code: "RPC_ERROR", retryPolicy: "retry-with-backoff" },
  { class: "SimulationError", code: "SIMULATION_ERROR", retryPolicy: "fail-fast" },
  { class: "TransactionError", code: "TRANSACTION_ERROR", retryPolicy: "fail-fast" },
  { class: "DeadlineError", code: "DEADLINE_EXCEEDED", retryPolicy: "fail-fast" },
  { class: "SlippageError", code: "SLIPPAGE_EXCEEDED", retryPolicy: "fail-fast" },
  { class: "InsufficientLiquidityError", code: "INSUFFICIENT_LIQUIDITY", retryPolicy: "fail-fast" },
  { class: "PairNotFoundError", code: "PAIR_NOT_FOUND", retryPolicy: "fail-fast" },
  { class: "WebhookDeliveryError", code: "WEBHOOK_DELIVERY_FAILED", retryPolicy: "retry-with-backoff" },
  { class: "ValidationError", code: "VALIDATION_ERROR", retryPolicy: "fail-fast" },
  { class: "InvalidThresholdError", code: "VALIDATION_ERROR", retryPolicy: "fail-fast" },
  { class: "FlashLoanError", code: "FLASH_LOAN_ERROR", retryPolicy: "fail-fast" },
  { class: "FlashLoanFailedError", code: "FLASH_LOAN_ERROR", retryPolicy: "fail-fast" },
  { class: "CrossChainError", code: "CROSS_CHAIN_ERROR", retryPolicy: "fail-fast" },
  { class: "CircuitBreakerError", code: "CIRCUIT_BREAKER", retryPolicy: "fail-fast" },
  { class: "PriceDeviationError", code: "PRICE_DEVIATION_TOO_HIGH", retryPolicy: "fail-fast" },
  { class: "StaleOracleError", code: "STALE_ORACLE_PAYLOAD", retryPolicy: "fail-fast" },
  { class: "SignerError", code: "NO_SIGNER", retryPolicy: "fail-fast" },
  { class: "OrderNotFoundError", code: "ORDER_NOT_FOUND", retryPolicy: "fail-fast" },
  { class: "InvalidOperationError", code: "INVALID_OPERATION", retryPolicy: "fail-fast" },
  { class: "StakingError", code: "STAKING_ERROR", retryPolicy: "fail-fast" },
  { class: "CooldownError", code: "COOLDOWN_ERROR", retryPolicy: "fail-fast" },
  { class: "MissingPriceFeedError", code: "MISSING_PRICE_FEED", retryPolicy: "fail-fast" },
  { class: "DecodeError", code: "DECODE_ERROR", retryPolicy: "fail-fast" },
  { class: "NotConfiguredError", code: "NOT_CONFIGURED", retryPolicy: "fail-fast" },
  { class: "WebhookError", code: "WEBHOOK_ERROR", retryPolicy: "fail-fast" },
  { class: "AddressNotFoundError", code: "ADDRESS_NOT_FOUND", retryPolicy: "fail-fast" },
  { class: "PortfolioCalculationError", code: "PORTFOLIO_CALCULATION_ERROR", retryPolicy: "fail-fast" },
  { class: "WebhookDisabledError", code: "WEBHOOK_DISABLED", retryPolicy: "fail-fast" },
];

/**
 * Network or RPC connection errors.
 */
export class NetworkError extends CoralSwapSDKError {
  constructor(message: string, details?: Record<string, unknown>) {
    super("NETWORK_ERROR", message, details);
    this.name = "NetworkError";
  }
}

/**
 * Connection pool has no healthy endpoints available.
 */
export class ConnectionPoolExhaustedError extends CoralSwapSDKError {
  constructor(message: string, details?: Record<string, unknown>) {
    super("CONNECTION_POOL_EXHAUSTED", message, details);
    this.name = "ConnectionPoolExhaustedError";
  }
}

/**
 * RPC endpoint errors (timeouts, rate limits).
 */
export class RpcError extends CoralSwapSDKError {
  constructor(message: string, details?: Record<string, unknown>) {
    super("RPC_ERROR", message, details);
    this.name = "RpcError";
  }
}

/**
 * Transaction simulation failures.
 */
export class SimulationError extends CoralSwapSDKError {
  constructor(message: string, details?: Record<string, unknown>) {
    super("SIMULATION_ERROR", message, details);
    this.name = "SimulationError";
  }
}

/**
 * Transaction submission or execution errors.
 */
export class TransactionError extends CoralSwapSDKError {
  readonly txHash?: string;

  constructor(
    message: string,
    txHash?: string,
    details?: Record<string, unknown>,
    code: string = "TRANSACTION_ERROR",
  ) {
    super(code, message, details);
    this.name = "TransactionError";
    this.txHash = txHash;
  }
}

/**
 * Deadline exceeded — either a transaction deadline rejected by the contract
 * or a retry deadline (`RetryOptions.deadlineMs`) reached by `withRetry`.
 *
 * This is the only `DeadlineError` class in the SDK; `@/utils/retry`
 * re-exports it, so `instanceof DeadlineError` matches regardless of which
 * module it was imported from.
 */
export class DeadlineError extends CoralSwapSDKError {
  /** The deadline that was exceeded. */
  readonly deadlineMs: number;
  /** Clock reading when the deadline was detected. */
  readonly nowMs: number;
  /** How far past the deadline `nowMs` was (never negative). */
  readonly pastDeadlineMs: number;

  constructor(deadline: number, nowMs: number = Date.now()) {
    super("DEADLINE_EXCEEDED", `Transaction deadline exceeded (deadline: ${deadline})`, {
      deadline,
    });
    this.name = "DeadlineError";
    this.deadlineMs = deadline;
    this.nowMs = nowMs;
    this.pastDeadlineMs = Math.max(0, nowMs - deadline);
  }
}

/**
 * Slippage tolerance exceeded.
 */
export class SlippageError extends CoralSwapSDKError {
  constructor(
    expected: bigint,
    actual: bigint,
    toleranceBps: number,
    additionalDetails?: Record<string, unknown>,
  ) {
    const message = additionalDetails?.message as string ||
      `Slippage tolerance exceeded. Expected ${expected}, got ${actual} (tolerance: ${toleranceBps} bps)`;
    super(
      "SLIPPAGE_EXCEEDED",
      message,
      {
        expected: expected.toString(),
        actual: actual.toString(),
        toleranceBps,
        ...additionalDetails,
      },
    );
    this.name = "SlippageError";
  }
}

/**
 * Insufficient liquidity in a pool.
 */
export class InsufficientLiquidityError extends CoralSwapSDKError {
  constructor(pairAddress: string, details?: Record<string, unknown>) {
    const message = (details?.message as string) || `Insufficient liquidity for pair ${pairAddress}`;
    super(
      "INSUFFICIENT_LIQUIDITY",
      message,
      { pairAddress, ...details },
    );
    this.name = "InsufficientLiquidityError";
  }
}


/**
 * Pool not found for a token pair.
 */
export class PairNotFoundError extends CoralSwapSDKError {
  constructor(tokenA: string, tokenB: string) {
    super("PAIR_NOT_FOUND", `Pair not found for tokens ${tokenA} / ${tokenB}`, {
      tokenA,
      tokenB,
    });
    this.name = "PairNotFoundError";
  }
}

/**
 * Webhook delivery failure.
 */
export class WebhookDeliveryError extends CoralSwapSDKError {
  constructor(webhookId: string, statusCode: number, retryCount: number) {
    super(
      "WEBHOOK_DELIVERY_FAILED",
      `Webhook ${webhookId} failed with status ${statusCode} after ${retryCount} retries`,
      { webhookId, statusCode, retryCount },
    );
    this.name = "WebhookDeliveryError";
  }
}

/**
 * Invalid input parameters.
 */
export class ValidationError extends CoralSwapSDKError {
  constructor(message: string, details?: Record<string, unknown>) {
    super("VALIDATION_ERROR", message, details);
    this.name = "ValidationError";
  }
}

/**
 * Threshold value is invalid.
 */
export class InvalidThresholdError extends ValidationError {
  constructor(alertType: string, value: number, min: number, max: number) {
    super(
      `${alertType} threshold ${value} is out of range (${min}-${max})`,
      { alertType, value, min, max },
    );
    this.name = "InvalidThresholdError";
  }
}

/**
 * Raised when decoding contract storage or XDR for a specific slot fails.
 * Carries the offending slot identifier in `details.slot` so callers can
 * distinguish decode failures from empty/missing slots.
 */
export class DecodeError extends CoralSwapSDKError {
  constructor(slot: string | number, message?: string, details?: Record<string, unknown>) {
    super("DECODE_ERROR", message ?? `Failed to decode slot ${slot}`, { slot, ...details });
    this.name = "DecodeError";
  }
}

/**
 * Flash loan specific errors.
 *
 * When the contract emits a FlashLoanFailed event, the decoded details are
 * attached as `event` so callers can inspect borrowedAmount and reason without
 * manually parsing XDR.
 */
export class FlashLoanError extends TransactionError {
  /** The amount that was attempted to be borrowed. */
  readonly borrowedAmount?: bigint;
  /** Address of the borrowed token. */
  readonly token?: string;
  /** Human-readable reason the flash loan failed. */
  readonly reason?: string;

  constructor(message: string, details?: Record<string, unknown>, txHash?: string) {
    super(message, txHash, details, "FLASH_LOAN_ERROR");
    this.name = "FlashLoanError";
    if (details) {
      Object.assign(this, details);
    }
  }
}

/**
 * Flash loan execution failed on-chain.
 */
export class FlashLoanFailedError extends FlashLoanError {
  readonly txHash?: string;
  readonly event?: Record<string, unknown>;

  constructor(
    message: string,
    txHash?: string,
    event?: Record<string, unknown>,
    details?: Record<string, unknown>,
  ) {
    super(message, {
      txHash,
      event,
      ...details,
    });
    this.name = "FlashLoanFailedError";
    this.txHash = txHash;
    this.event = event;
  }
}

/**
 * Cross-chain routing or bridge execution errors (Squid Router integration).
 */
export class CrossChainError extends TransactionError {
  constructor(message: string, details?: Record<string, unknown>, txHash?: string) {
    super(message, txHash, details, "CROSS_CHAIN_ERROR");
    this.name = "CrossChainError";
  }
}

/**
 * Circuit breaker triggered (pool is paused).
 */
export class CircuitBreakerError extends CoralSwapSDKError {
  constructor(pairAddress: string) {
    super("CIRCUIT_BREAKER", `Pool is paused for pair ${pairAddress}`, {
      pairAddress,
    });
    this.name = "CircuitBreakerError";
  }
}

/**
 * RedStone oracle price deviation exceeded the configured threshold.
 */
export class PriceDeviationError extends CoralSwapSDKError {
  constructor(
    executionPriceBps: number,
    oraclePriceBps: number,
    maxDeviationBps: number,
  ) {
    super(
      "PRICE_DEVIATION_TOO_HIGH",
      `Execution price deviates ${executionPriceBps} bps from oracle price (max allowed: ${maxDeviationBps} bps)`,
      { executionPriceBps, oraclePriceBps, maxDeviationBps },
    );
    this.name = "PriceDeviationError";
  }
}

/**
 * RedStone oracle payload is stale (older than the allowed staleness window).
 */
export class StaleOracleError extends CoralSwapSDKError {
  constructor(asset: string, lastUpdate: number, maxAge: number) {
    super(
      "STALE_ORACLE_PAYLOAD",
      `RedStone payload for ${asset} is stale (last update: ${lastUpdate}, max age: ${maxAge}ms)`,
      { asset, lastUpdate, maxAge },
    );
    this.name = "StaleOracleError";
  }
}

/**
 * No signing key configured.
 */
export class SignerError extends CoralSwapSDKError {
  constructor() {
    super(
      "NO_SIGNER",
      "No signing key configured. Provide secretKey in config or use external signing.",
    );
    this.name = "SignerError";
  }
}

/**
 * Order not found or already cancelled.
 */
export class OrderNotFoundError extends CoralSwapSDKError {
  constructor(orderId: string) {
    super("ORDER_NOT_FOUND", `Order ${orderId} not found or has been cancelled`, { orderId });
    this.name = "OrderNotFoundError";
  }
}

/**
 * Invalid operation attempted (e.g. cancelling a filled order).
 */
export class InvalidOperationError extends CoralSwapSDKError {
  constructor(message: string, details?: Record<string, unknown>) {
    super("INVALID_OPERATION", message, details);
    this.name = "InvalidOperationError";
  }
}

/**
 * Staking-specific error (e.g. no rewards pending).
 */
export class StakingError extends CoralSwapSDKError {
  constructor(message: string, details?: Record<string, unknown>) {
    super("STAKING_ERROR", message, details);
    this.name = "StakingError";
  }
}

/**
 * Cooldown period has not elapsed.
 */
export class CooldownError extends CoralSwapSDKError {
  readonly cooldownEnd: number;
  readonly canWithdrawAt: Date;

  constructor(cooldownEnd: bigint | number) {
    const end = typeof cooldownEnd === "bigint" ? Number(cooldownEnd) : cooldownEnd;
    super("COOLDOWN_ERROR", `Cooldown period active until block ${end}`, { cooldownEnd });
    this.name = "CooldownError";
    this.cooldownEnd = end;
    this.canWithdrawAt = new Date(end * 1000);
  }
}

/**
 * Price feed unavailable for a token.
 *
 * Thrown when a token's USD price cannot be derived from on-chain reserves
 * because no stablecoin-paired pool exists or the pool has zero reserves.
 */
export class MissingPriceFeedError extends CoralSwapSDKError {
  readonly tokenAddress: string;
  readonly fallbackUsed: boolean;

  constructor(tokenAddress: string, fallbackUsed = false) {
    const message = fallbackUsed
      ? `Price feed missing for token ${tokenAddress}; using zero-value fallback`
      : `Price feed missing for token ${tokenAddress}; no stablecoin pair found`;
    super("MISSING_PRICE_FEED", message, { tokenAddress, fallbackUsed });
    this.name = "MissingPriceFeedError";
    this.tokenAddress = tokenAddress;
    this.fallbackUsed = fallbackUsed;
  }
}

/**
 * A required network deployment or SDK provider has not been configured.
 *
 * When the missing setting has a name (e.g. `factoryAddress`), pass it as
 * `details.configKey`: it is mirrored on {@link configKey} so callers can
 * branch on the class *and* on the key instead of matching message text.
 * An optional `hint` is appended to the message, keeping the failure
 * actionable — it should say which key, network or env variable to set.
 */
export class NotConfiguredError extends CoralSwapSDKError {
  /** Missing configuration key (`details.configKey`), when one is known. */
  readonly configKey?: string;

  constructor(
    resource: string,
    details?: Record<string, unknown>,
    hint?: string,
  ) {
    const configKey =
      typeof details?.configKey === "string" ? details.configKey : undefined;
    super(
      "NOT_CONFIGURED",
      hint ? `${resource} is not configured — ${hint}` : `${resource} is not configured`,
      { resource, ...details },
    );
    this.name = "NotConfiguredError";
    this.configKey = configKey;
  }
}

/**
 * Webhook delivery or registration errors.
 *
 * Raised for programmer mistakes during registration or dispatch
 * (invalid webhook id, unsupported URL scheme, etc.). Endpoints that
 * simply fail to acknowledge a delivery return a
 * {@link WebhookDeliveryResult} with `delivered: false` rather than
 * throwing this error.
 */
export class WebhookError extends CoralSwapSDKError {
  constructor(message: string, details?: Record<string, unknown>) {
    super("WEBHOOK_ERROR", message, details);
    this.name = "WebhookError";
  }
}

/**
 * Address not found on the network.
 *
 * Thrown when a queried address has no on-chain state (no positions, no
 * contract code) or the RPC cannot resolve it.
 */
export class AddressNotFoundError extends CoralSwapSDKError {
  readonly address: string;
  readonly network: string;

  constructor(address: string, network: string) {
    super(
      "ADDRESS_NOT_FOUND",
      `Address ${address} not found on ${network}`,
      { address, network },
    );
    this.name = "AddressNotFoundError";
    this.address = address;
    this.network = network;
  }
}

/**
 * Portfolio calculation failed for a specific pool.
 *
 * Thrown when an error occurs while computing position value, reserves,
 * or token balances for a particular pool during portfolio aggregation.
 */
export class PortfolioCalculationError extends CoralSwapSDKError {
  readonly failedPool: string;
  readonly reason: string;

  constructor(failedPool: string, reason: string) {
    super(
      "PORTFOLIO_CALCULATION_ERROR",
      `Portfolio calculation failed for pool ${failedPool}: ${reason}`,
      { failedPool, reason },
    );
    this.name = "PortfolioCalculationError";
    this.failedPool = failedPool;
    this.reason = reason;
  }
}

/**
 * Raised by {@link WebhookModule.sendWebhook} when the targeted
 * webhook has been auto-disabled after recording the configured
 * number of consecutive delivery failures. Callers can match on
 * this class — rather than string-matching — to programmatically
 * decide whether to surface the failure to the user, retry on a
 * backoff, or call {@link WebhookModule.enableWebhook}.
 *
 * Extends {@link WebhookError} so existing `instanceof WebhookError`
 * checks remain backward-compatible.
 */
export class WebhookDisabledError extends WebhookError {
  override readonly code = "WEBHOOK_DISABLED";
  readonly webhookId: string;
  readonly consecutiveFailures: number;

  constructor(
    webhookId: string,
    consecutiveFailures: number,
    details?: Record<string, unknown>,
  ) {
    super(
      `webhook "${webhookId}" is disabled after ${consecutiveFailures} consecutive failures`,
      { webhookId, consecutiveFailures, ...details },
    );
    this.name = "WebhookDisabledError";
    this.webhookId = webhookId;
    this.consecutiveFailures = consecutiveFailures;
  }
}

/**
 * Extract pair address from error details or message.
 */
function extractPairAddress(err: unknown): string {
  if (err && typeof err === "object") {
    const details = (err as { details?: { pairAddress?: string; pair?: string } })
      .details;
    if (details?.pairAddress) return details.pairAddress;
    if (details?.pair) return details.pair;
  }

  const message = err instanceof Error ? err.message : String(err);
  // Try to extract Stellar address pattern (C or G followed by 47-55 alphanumeric chars)
  // Real Stellar addresses are 56 chars, but we're flexible for test addresses
  const addressMatch = message.match(/[CG][A-Z0-9]{47,55}/i);
  if (addressMatch) return addressMatch[0];

  return "unknown";
}

/**
 * Map Soroban contract error codes to SDK errors.
 *
 * Contract error codes are returned in the format: Error(Contract, #XXX)
 * where XXX is the error code defined in the contract.
 *
 * Code ownership is defined once in `src/errors/parser.ts`
 * (`CONTRACT_ERROR_RANGES`): Pair owns 100-119, Router owns 200-219 and
 * Factory owns 300-319. The cases below must stay inside those ranges so a
 * code resolves to the same contract here and in
 * {@link ErrorParser.parseContractError}.
 */
function mapContractError(
  code: number,
  err: unknown,
): CoralSwapSDKError | null {
  const message = ErrorParser.parseContractError(code);

  // Core pair contract errors (100-113)
  switch (code) {
    case 100: // Invalid token pair / AlreadyInitialized
      return new ValidationError(message || "Invalid token pair", {
        contractErrorCode: code,
      });
    case 101: // Insufficient liquidity
      return new InsufficientLiquidityError(extractPairAddress(err), {
        contractErrorCode: code,
        message,
      });
    case 102: // Slippage exceeded
      return new SlippageError(0n, 0n, 0, {
        contractErrorCode: code,
        message,
      });
    case 103: // Deadline exceeded
      return new DeadlineError(0);
    case 104: // Invalid amount
      return new ValidationError(message || "Invalid amount", {
        contractErrorCode: code,
      });
    case 105: // Insufficient input amount
      return new ValidationError(message || "Insufficient input amount", {
        contractErrorCode: code,
      });
    case 106: // Reentrancy detected
      return new FlashLoanError("Reentrancy detected", {
        contractErrorCode: code,
      });
    case 107: // Flash loan callback failed
      return new FlashLoanError("Flash loan callback failed", {
        contractErrorCode: code,
      });
    case 108: // Flash loan repayment insufficient
      return new FlashLoanError("Flash loan repayment insufficient", {
        contractErrorCode: code,
      });
    case 109: // Circuit breaker / paused
      return new CircuitBreakerError(extractPairAddress(err));
    case 110: // Unauthorized
      return new ValidationError(message || "Unauthorized", {
        contractErrorCode: code,
      });
    case 111: // Invalid recipient
      return new ValidationError(message || "Invalid recipient", {
        contractErrorCode: code,
      });
    case 112: // Overflow
      return new ValidationError(message || "Overflow", {
        contractErrorCode: code,
      });
    case 113: // K invariant violated
      return new ValidationError(message || "K invariant violated", {
        contractErrorCode: code,
      });

    // Router contract errors (200-207)
    case 200: // Router already initialized
      return new InvalidOperationError(message || "Router already initialized", {
        contractErrorCode: code,
      });
    case 201: // Invalid swap path
      return new ValidationError(message || "Invalid swap path", {
        contractErrorCode: code,
      });
    case 202: // Insufficient output amount (slippage)
      return new SlippageError(0n, 0n, 0, {
        contractErrorCode: code,
        message,
      });
    case 203: // Excessive input amount
      return new ValidationError(message || "Excessive input amount", {
        contractErrorCode: code,
      });
    case 204: // Expired deadline
      return new DeadlineError(0);
    case 205: // Insufficient liquidity
      return new InsufficientLiquidityError(extractPairAddress(err), {
        contractErrorCode: code,
        message,
      });
    case 206: // Pair not found
      return new PairNotFoundError("unknown", "unknown");
    case 207: // Identical tokens
      return new ValidationError(message || "Identical tokens", {
        contractErrorCode: code,
      });

    // Factory contract errors (300-304)
    case 300: // Factory already initialized
      return new InvalidOperationError(message || "Factory already initialized", {
        contractErrorCode: code,
      });
    case 301: // Unauthorized caller
      return new ValidationError(message || "Unauthorized caller", {
        contractErrorCode: code,
      });
    case 302: // Pair already exists
      return new InvalidOperationError(message || "Pair already exists", {
        contractErrorCode: code,
      });
    case 303: // Zero address provided
      return new ValidationError(message || "Zero address provided", {
        contractErrorCode: code,
      });
    case 304: // Invalid fee configuration
      return new ValidationError(message || "Invalid fee configuration", {
        contractErrorCode: code,
      });

    default:
      return null;
  }
}

/**
 * Map a raw error to the appropriate typed error class.
 *
 * This function provides intelligent error mapping with:
 * - Soroban contract error code detection
 * - Regex-based data extraction from error messages
 * - Context preservation from error details
 * - Fallback to generic error types
 */
export function mapError(err: unknown): CoralSwapSDKError {
  if (err instanceof CoralSwapSDKError) return err;

  const message = err instanceof Error ? err.message : String(err);
  const normalizedMessage = message.toLowerCase();

  // Check for Soroban contract error codes: Error(Contract, #XXX)
  const errorCode = ErrorParser.extractErrorCode(err);
  if (errorCode !== null) {
    const mappedError = mapContractError(errorCode, err);
    if (mappedError) return mappedError;
  }

  // -----------------------------------------------------------------------
  // Soroban host-level error strings (no numeric contract code)
  //
  // The Soroban runtime and RPC return these when the contract itself did
  // not emit an #[contracterror]. Normalize them early so downstream
  // consumers get a stable, typed error class instead of UNKNOWN_ERROR.
  // -----------------------------------------------------------------------

  // Authentication failures — missing/bad signature, wrong source, etc.
  if (
    normalizedMessage.includes("auth") ||
    normalizedMessage.includes("badauth") ||
    normalizedMessage.includes("bad auth") ||
    (normalizedMessage.includes("unauthorized") && normalizedMessage.includes("sign"))
  ) {
    return new SignerError();
  }

  // Resource-budget exhaustion (compute, memory, instructions)
  if (
    normalizedMessage.includes("budget") ||
    normalizedMessage.includes("exceededbudget") ||
    normalizedMessage.includes("resource exhausted") ||
    normalizedMessage.includes("exceeded resource")
  ) {
    return new SimulationError(
      `Soroban resource budget exceeded: ${message}`,
      { reason: 'budget_exceeded', sorobanError: message },
    );
  }

  // Generic Soroban simulation / execution failures
  if (
    normalizedMessage.includes("hosterror") ||
    /failed/.test(normalizedMessage) && !normalizedMessage.includes("flash loan")
  ) {
    return new SimulationError(message);
  }

  // Extract deadline value from message - improved regex
  const deadlineMatch = message.match(/deadline[^\d]*(\d+)/i);
  if (message.includes("EXPIRED") || normalizedMessage.includes("deadline")) {
    const deadline = deadlineMatch ? parseInt(deadlineMatch[1], 10) : 0;
    return new DeadlineError(deadline);
  }

  // Extract slippage amounts from message
  if (normalizedMessage.includes("slippage") || message.includes("INSUFFICIENT_OUTPUT")) {
    const expectedMatch = message.match(/expected[:\s]*(\d+)/i);
    const actualMatch = message.match(/(?:got|actual)[:\s]*(\d+)/i);
    const toleranceMatch = message.match(/tolerance[:\s]*(\d+)/i);

    const expected = expectedMatch ? BigInt(expectedMatch[1]) : 0n;
    const actual = actualMatch ? BigInt(actualMatch[1]) : 0n;
    const tolerance = toleranceMatch ? parseInt(toleranceMatch[1], 10) : 0;

    return new SlippageError(expected, actual, tolerance);
  }

  // Extract pair address for liquidity errors
  if (
    normalizedMessage.includes("liquidity") ||
    message.includes("INSUFFICIENT_LIQUIDITY")
  ) {
    return new InsufficientLiquidityError(extractPairAddress(err));
  }

  // Circuit breaker / paused pool - check before other patterns
  if (
    normalizedMessage.includes("circuit") ||
    normalizedMessage.includes("paused")
  ) {
    return new CircuitBreakerError(extractPairAddress(err));
  }

  // Network connectivity errors
  if (
    message.includes("ECONNRESET") ||
    message.includes("ETIMEDOUT") ||
    message.includes("ENOTFOUND") ||
    message.includes("ENETUNREACH")
  ) {
    return new NetworkError(message);
  }

  // RPC-specific errors
  if (
    normalizedMessage.includes("rate limit") ||
    normalizedMessage.includes("too many requests") ||
    message.includes("RPC") ||
    message.includes("429")
  ) {
    return new RpcError(message);
  }

  // Soroban auth / signing failures are distinct from generic validation errors.
  if (
    normalizedMessage.includes("auth") ||
    normalizedMessage.includes("authorization") ||
    normalizedMessage.includes("require_auth") ||
    normalizedMessage.includes("missing auth") ||
    normalizedMessage.includes("missing authorization")
  ) {
    return new SignerError();
  }

  // Budget / resource exhaustion during simulation or execution.
  if (
    normalizedMessage.includes("out of budget") ||
    normalizedMessage.includes("budget exceeded") ||
    normalizedMessage.includes("budget exhausted") ||
    normalizedMessage.includes("resource limit") ||
    normalizedMessage.includes("instruction limit") ||
    normalizedMessage.includes("insufficient budget") ||
    normalizedMessage.includes("max instructions")
  ) {
    return new SimulationError(message, { reason: 'budget_exceeded' });
  }

  // Sequence mismatch / stale account sequence numbers on submission.
  if (
    normalizedMessage.includes("bad seq") ||
    normalizedMessage.includes("bad_seq") ||
    normalizedMessage.includes("bad sequence") ||
    normalizedMessage.includes("sequence number") ||
    normalizedMessage.includes("sequence is too low") ||
    message.includes("TX_BAD_SEQ") ||
    message.includes("BAD_SEQ")
  ) {
    return new TransactionError(message);
  }

  // Signer errors
  if (
    normalizedMessage.includes("signing") ||
    normalizedMessage.includes("signer") ||
    message.includes("NO_SIGNER") ||
    normalizedMessage.includes("private key")
  ) {
    return new SignerError();
  }

  // Flash loan errors
  if (
    normalizedMessage.includes("flash loan") ||
    normalizedMessage.includes("flash_loan") ||
    normalizedMessage.includes("reentrancy") ||
    normalizedMessage.includes("callback")
  ) {
    return new FlashLoanError(message);
  }

  // Validation errors - be more specific to avoid false matches
  if (
    (normalizedMessage.includes("invalid") && !normalizedMessage.includes("active")) ||
    normalizedMessage.includes("validation") ||
    normalizedMessage.includes("required") ||
    normalizedMessage.includes("must be")
  ) {
    return new ValidationError(message);
  }

  // Order not found / already cancelled
  if (
    normalizedMessage.includes("order not found") ||
    message.includes("ORDER_NOT_FOUND") ||
    normalizedMessage.includes("already cancelled")
  ) {
    const orderIdMatch = message.match(/order\s+([^\s]+)/i);
    return new OrderNotFoundError(orderIdMatch?.[1] ?? "unknown");
  }

  // Invalid operation (e.g. cancelling a filled order)
  if (
    normalizedMessage.includes("invalid operation") ||
    message.includes("INVALID_OPERATION") ||
    normalizedMessage.includes("already filled")
  ) {
    return new InvalidOperationError(message);
  }

  // Pair not found
  if (
    normalizedMessage.includes("pair not found") ||
    normalizedMessage.includes("no pair") ||
    message.includes("PAIR_NOT_FOUND")
  ) {
    return new PairNotFoundError("unknown", "unknown");
  }

  // Simulation errors
  if (normalizedMessage.includes("simulation") || message.includes("SIMULATION_FAILED")) {
    return new SimulationError(message);
  }

  // Transaction errors
  if (
    normalizedMessage.includes("transaction") ||
    message.includes("TX_FAILED") ||
    normalizedMessage.includes("tx failed")
  ) {
    return new TransactionError(message);
  }

  return new CoralSwapSDKError("UNKNOWN_ERROR", message, {
    originalError: {
      name: err instanceof Error ? err.name : typeof err,
      message: err instanceof Error ? err.message : String(err),
    },
  });
}
