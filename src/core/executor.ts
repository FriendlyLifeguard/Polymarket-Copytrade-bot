import type { Trade } from "@polymarket/clob-client";
import type { PolyClient } from "./client";
import type { Store, TraderConfig } from "../state/store";
import type { SessionLog } from "../state/session-log";
import { computeMirroredSize } from "./sizer";
import { withRetry } from "../utils/retry";
import { logger } from "../utils/logger";

export interface ExecuteOptions {
  slippage: number;
}

export async function executeMirroredTrade(
  sourceTrade: Trade,
  cfg: TraderConfig,
  store: Store,
  client: PolyClient,
  sessionLog: SessionLog,
  opts: ExecuteOptions
): Promise<void> {
  const raw = sourceTrade as unknown as Record<string, unknown>;
  const { id, asset_id, side, size, price, match_time } = sourceTrade;
  const title   = String(raw["title"]      ?? "unknown market");
  const outcome = String(raw["outcome"]    ?? "unknown outcome");
  const eventSlug = String(raw["event_slug"] ?? "");
  const tradeTs = Number(match_time); // already ms from client mapping
  const tradeSide = side as "BUY" | "SELL";

  // Per spec: only handle BUY. SELL is a bonus feature gated by mirrorSells.
  if (tradeSide === "SELL" && !cfg.mirrorSells) {
    store.updateTraderCursor(cfg.address, tradeTs);
    return;
  }

  // Deduplication guard
  if (store.hasExecutedTrade(id)) {
    logger.debug(`Trade ${id} already executed, skipping`);
    store.updateTraderCursor(cfg.address, tradeTs);
    return;
  }

  const shareSize = parseFloat(size);
  const tradePrice = parseFloat(price);

  if (isNaN(shareSize) || isNaN(tradePrice) || shareSize <= 0 || tradePrice <= 0) {
    logger.warn(`[${cfg.address.slice(0, 8)}…] Trade ${id} has invalid size/price (${size}/${price}), skipping`);
    store.updateTraderCursor(cfg.address, tradeTs);
    return;
  }

  // Use usdcSize from the /activity API if available (pre-computed USDC value).
  // Fallback: shares × price for BUY, raw share count for SELL.
  const usdcSize = Number(raw["usdc_size"] ?? 0);
  const sourceValue = tradeSide === "BUY"
    ? (usdcSize > 0 ? usdcSize : shareSize * tradePrice)
    : shareSize;

  const remaining = store.remainingBudget(cfg.address);

  const { size: mirroredSize, skip, reason } = computeMirroredSize(
    sourceValue,
    cfg,
    remaining
  );

  if (skip) {
    logger.warn(`[${cfg.address.slice(0, 8)}…] Skipping trade ${id}: ${reason}`);
    store.updateTraderCursor(cfg.address, tradeTs);
    return;
  }

  const sourceUsdcDisplay = tradeSide === "BUY" ? `$${sourceValue.toFixed(2)}` : `${shareSize} shares`;

  logger.info(
    `[${cfg.address.slice(0, 8)}…] Detected ${tradeSide}: "${title}" — ${outcome}` +
    ` | token: ${asset_id.slice(0, 10)}…` +
    ` | source: ${shareSize} shares @ $${tradePrice} (${sourceUsdcDisplay})` +
    ` | mirroring: ${tradeSide === "BUY" ? `$${mirroredSize} USDC` : `${mirroredSize} shares`}` +
    (reason ? ` | ${reason}` : "") +
    (eventSlug ? ` | event: ${eventSlug}` : "")
  );

  let orderId: string | null = null;
  let filledSize = 0;
  let txHash: string | null = null;

  try {
    const result = await withRetry(
      () => client.submitMarketOrder(asset_id, sourceTrade.market, tradeSide, mirroredSize, opts.slippage),
      `submitOrder(${id})`
    );
    orderId = result.orderId;
    logger.info(`[${cfg.address.slice(0, 8)}…] Order submitted — id: ${orderId ?? "unknown"}, status: ${result.status}`);

    // Await fill info (on-chain + WebSocket race) to get the exact filled amount.
    // Even when txHash comes back immediately (matched on submission),
    // the fill event is the source of truth for partial fills.
    if (orderId) {
      const settlement = await client.settlement.waitForFill(orderId);

      if (settlement) {
        if (settlement.failed) {
          logger.error(`[${cfg.address.slice(0, 8)}…] On-chain failure for order ${orderId}`);
        } else {
          txHash = settlement.txHash ?? result.txHash;
          if (txHash) {
            logger.info(`[${cfg.address.slice(0, 8)}…] Confirmed: https://polygonscan.com/tx/${txHash}`);
          } else {
            logger.warn(`[${cfg.address.slice(0, 8)}…] Confirmed but no tx hash for order ${orderId}`);
          }

          if (settlement.fill) {
            // Cap at intended order size — never deduct more than we meant to spend
            filledSize = Math.min(settlement.fill.sizeMatched, mirroredSize);
            if (settlement.fill.sizeMatched < settlement.fill.originalSize) {
              logger.info(
                `[${cfg.address.slice(0, 8)}…] Partial fill: $${settlement.fill.sizeMatched.toFixed(2)}/$${settlement.fill.originalSize.toFixed(2)}` +
                ` — deducting $${filledSize.toFixed(2)} of intended $${mirroredSize.toFixed(2)}`
              );
            }
          } else {
            // Confirmed but no fill size data — query REST for actual fill before assuming full
            const restResult = await client.getOrderFillSize(orderId);
            if (restResult !== null && restResult.filledUSDC > 0) {
              filledSize = Math.min(restResult.filledUSDC, mirroredSize);
              txHash = restResult.txHash ?? result.txHash;
              if (txHash) {
                logger.info(`[${cfg.address.slice(0, 8)}…] Confirmed: https://polygonscan.com/tx/${txHash}`);
              }
              logger.info(`[${cfg.address.slice(0, 8)}…] Confirmed (REST fill): order ${orderId} filled $${filledSize.toFixed(2)}`);
            } else {
              filledSize = mirroredSize;
              txHash = result.txHash;
              logger.warn(`[${cfg.address.slice(0, 8)}…] Confirmed but no fill data available — assuming full fill ($${mirroredSize.toFixed(2)})`);
            }
          }
        }
      } else {
        if (!client.settlement.hasChainListener()) {
          // No on-chain listener — fall back to REST order status
          logger.warn(`[${cfg.address.slice(0, 8)}…] No WebSocket settlement for order ${orderId} — checking REST`);
          const restResult = await client.getOrderFillSize(orderId);
          if (restResult !== null && restResult.filledUSDC > 0) {
            filledSize = Math.min(restResult.filledUSDC, mirroredSize);
            txHash = restResult.txHash ?? result.txHash;
            if (txHash) {
              logger.info(`[${cfg.address.slice(0, 8)}…] Confirmed: https://polygonscan.com/tx/${txHash}`);
            }
            logger.info(`[${cfg.address.slice(0, 8)}…] REST fallback: order ${orderId} filled $${filledSize.toFixed(2)}`);
          } else {
            logger.warn(`[${cfg.address.slice(0, 8)}…] Order ${orderId} — no fill confirmed, assuming unfilled`);
          }
        } else {
          // On-chain + WebSocket both timed out — assume unfilled
          logger.warn(`[${cfg.address.slice(0, 8)}…] On-chain + WebSocket timed out for order ${orderId}, assuming unfilled`);
        }
      }
    } else if (result.txHash) {
      // No orderId but got txHash — can't query REST without orderId, assume full fill
      txHash = result.txHash;
      logger.info(`[${cfg.address.slice(0, 8)}…] Confirmed: https://polygonscan.com/tx/${txHash}`);
      logger.warn(`[${cfg.address.slice(0, 8)}…] No orderId to verify fill size — assuming full fill ($${mirroredSize.toFixed(2)})`);
      filledSize = mirroredSize;
    }
  } catch (err) {
    logger.error(`[${cfg.address.slice(0, 8)}…] Order failed for trade ${id}: ${String(err)}`);
    store.updateTraderCursor(cfg.address, tradeTs);
    return;
  }

  // No fill — skip recording, advance cursor, move on
  if (filledSize <= 0) {
    store.updateTraderCursor(cfg.address, tradeTs);
    return;
  }

  // Record successful fill
  if (tradeSide === "BUY") {
    store.spendBudget(cfg.address, filledSize);
  }

  const executedTrade = {
    id,
    traderAddress: cfg.address,
    marketId: sourceTrade.market,
    tokenId: asset_id,
    side: tradeSide,
    sourceSize: shareSize,
    sourceUsdcValue: sourceValue,
    mirroredSize: filledSize,
    price: tradePrice,
    outcome,
    title,
    orderId,
    txHash,
    executedAt: Date.now(),
  };
  store.recordTrade(executedTrade);
  sessionLog.recordTrade(executedTrade);

  store.updateTraderCursor(cfg.address, tradeTs);

  const budgetLeft = store.remainingBudget(cfg.address);
  logger.info(`[${cfg.address.slice(0, 8)}…] Budget remaining: $${budgetLeft.toFixed(2)} / $${cfg.budget}`);

  if (budgetLeft <= 0) {
    logger.warn(`[${cfg.address.slice(0, 8)}…] Budget exhausted — stopping trader`);
    const updated = store.getTrader(cfg.address);
    if (updated) {
      updated.active = false;
      store.upsertTrader(updated);
    }
  }
}
