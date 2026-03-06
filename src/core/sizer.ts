import type { TraderConfig } from "../state/store";

export interface SizeResult {
  size: number;
  skip: boolean;
  reason?: string;
}

/**
 * Compute the mirrored BUY size in USDC applying all risk constraints:
 *   copied = sourceUsdcValue × copyPct
 *   final  = min(copied, maxTradeSize, remainingBudget)
 */
export function computeMirroredSize(
  sourceUsdcValue: number,
  cfg: TraderConfig,
  remainingBudget: number
): SizeResult {
  const copied = sourceUsdcValue * cfg.copyPct;

  if (copied <= 0) {
    return { size: 0, skip: true, reason: "copied size is zero" };
  }

  let final = copied;
  let capReason: string | undefined;

  if (final > cfg.maxTradeSize) {
    final = cfg.maxTradeSize;
    capReason = `capped by maxTradeSize (${cfg.maxTradeSize})`;
  }

  if (final > remainingBudget) {
    final = remainingBudget;
    capReason = `capped by remainingBudget (${remainingBudget.toFixed(2)})`;
  }

  // Round down to USDC cents
  final = Math.floor(final * 100) / 100;

  if (final <= 0) {
    return {
      size: 0,
      skip: true,
      reason: capReason ?? "size reduced to zero after constraints",
    };
  }

  return { size: final, skip: false, reason: capReason };
}
