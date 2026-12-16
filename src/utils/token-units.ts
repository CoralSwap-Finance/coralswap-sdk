/**
 * Convert a raw reserve ratio into human token units at a caller-selected scale.
 * `numerator` is denominated in the output token and `denominator` in the input
 * token, so the decimal adjustment is 10^(inputDecimals - outputDecimals).
 */
export function scaleTokenRatio(
  numerator: bigint,
  denominator: bigint,
  outputDecimals: number,
  inputDecimals: number,
  scale: bigint,
): bigint {
  if (denominator === 0n) return 0n;

  const decimalsDelta = inputDecimals - outputDecimals;
  if (decimalsDelta >= 0) {
    return (numerator * scale * 10n ** BigInt(decimalsDelta)) / denominator;
  }
  return (numerator * scale) / (denominator * 10n ** BigInt(-decimalsDelta));
}
