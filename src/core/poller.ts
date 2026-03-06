import type { PolyClient } from "./client";
import type { Store } from "../state/store";
import type { SessionLog } from "../state/session-log";
import { executeMirroredTrade } from "./executor";
import { withRetry, sleep } from "../utils/retry";
import { logger } from "../utils/logger";

export interface PollOptions {
  intervalMs: number;
  slippage: number;
}

/**
 * Starts a polling loop for all active traders in the store.
 * Supports multiple trader addresses simultaneously.
 * Returns a stop function; caller is responsible for signal handling.
 */
export function startPoller(
  store: Store,
  client: PolyClient,
  sessionLog: SessionLog,
  opts: PollOptions
): () => void {
  let running = true;

  const stop = () => {
    running = false;
    logger.info("Poller stopped. State persisted.");
  };

  (async () => {
    logger.info(
      `Polling every ${opts.intervalMs / 1000}s`
    );

    while (running) {
      const traders = store.getAllTraders().filter((t) => t.active);

      if (traders.length === 0) {
        logger.info("All budgets exhausted — no active traders remaining. Exiting.");
        sessionLog.finalize();
        client.settlement.stop();
        store.reset();
        process.exit(0);
      }

      // Poll all active traders in parallel
      await Promise.allSettled(
        traders.map(async (cfg) => {
          try {
            const trades = await withRetry(
              () => client.getTradesForAddress(cfg.address, cfg.lastTradeTs),
              `getTradesForAddress(${cfg.address.slice(0, 8)}…)`,
              { maxAttempts: 3, baseDelayMs: 1000 }
            );

            if (trades.length === 0) return;

            logger.debug(
              `[${cfg.address.slice(0, 8)}…] ${trades.length} new trade(s) from API`
            );

            for (const trade of trades) {
              // Re-fetch cfg each iteration so budget/active reflects updates mid-loop
              const latestCfg = store.getTrader(cfg.address);
              if (!latestCfg?.active) break;

              await executeMirroredTrade(
                trade,
                latestCfg,
                store,
                client,
                sessionLog,
                { slippage: opts.slippage }
              );
            }
          } catch (err) {
            logger.error(
              `Error polling ${cfg.address.slice(0, 8)}…: ${String(err)}`
            );
          }
        })
      );

      if (running) await sleep(opts.intervalMs);
    }
  })().catch((err) => {
    logger.error(`Fatal poller error: ${String(err)}`);
    sessionLog.finalize();
    client.settlement.stop();
    store.reset();
    process.exit(1);
  });

  return stop;
}
