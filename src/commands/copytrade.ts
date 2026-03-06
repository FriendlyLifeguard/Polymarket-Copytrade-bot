import { PolyClient } from "../core/client";
import { Store, type TraderConfig } from "../state/store";
import { SessionLog, type TraderProfile } from "../state/session-log";
import { startPoller } from "../core/poller";
import { withRetry } from "../utils/retry";
import { logger } from "../utils/logger";

export interface CopytradeOptions {
  privateKey: string;
  funderAddress?: string;
  traderAddresses: string[];
  budget: number;
  copyPct: number;     // 0–1
  maxTradeSize: number;
  slippage: number;    // ticks to add/subtract from best price
}

const POLL_INTERVAL_MS = 1_000;

export async function copytrade(opts: CopytradeOptions): Promise<void> {
  const store = new Store();

  if (!store.exists() || !store.getWalletAddress()) {
    logger.error("No account found. Run 'npm run setup-account' first to initialize your wallet.");
    process.exit(1);
  }

  logger.info("Connecting to Polymarket…");
  let client: PolyClient;
  try {
    client = await withRetry(
      () => PolyClient.create(opts.privateKey, opts.funderAddress),
      "PolyClient.create"
    );
  } catch (err) {
    logger.error(`Failed to connect: ${String(err)}`);
    process.exit(1);
  }

  logger.info(`Connected as: ${client.walletAddress} (funder: ${client.funderAddress})`);

  // Check USDC.e balance if RPC is available
  const balance = await client.getUSDCBalance();
  if (balance !== null) {
    logger.info(`Funder wallet USDC.e balance: $${balance.toFixed(2)}`);
    if (opts.budget > balance) {
      logger.error(`Insufficient balance: budget is $${opts.budget} but wallet only has $${balance.toFixed(2)} USDC.e`);
      process.exit(1);
    }
  }

  // Start settlement tracking (WebSocket + on-chain listener if POLYGON_RPC_URL is set)
  client.settlement.start();

  // Deactivate any saved traders not in the current CLI args
  const activeAddresses = new Set(opts.traderAddresses.map((a) => a.toLowerCase()));
  for (const saved of store.getAllTraders()) {
    if (saved.active && !activeAddresses.has(saved.address)) {
      logger.info(`Deactivating stale trader: ${saved.address}`);
      saved.active = false;
      store.upsertTrader(saved);
    }
  }

  for (const rawAddress of opts.traderAddresses) {
    const address = rawAddress.toLowerCase();

    const cfg: TraderConfig = {
      address,
      budget: opts.budget,
      copyPct: opts.copyPct,
      maxTradeSize: opts.maxTradeSize,
      slippage: opts.slippage,
      spentBudget: 0,
      active: true,
      mirrorSells: false,
      // Round up to next whole second so the API `start` param (which floors to seconds)
      // never includes trades from the current second or earlier.
      lastTradeTs: Math.ceil(Date.now() / 1000) * 1000,
    };
    store.upsertTrader(cfg);

    const remaining = store.remainingBudget(address);
    logger.info(
      `Watching: ${address}` +
      ` | budget: $${opts.budget} ($${remaining.toFixed(2)} remaining)` +
      ` | copy: ${(opts.copyPct * 100).toFixed(1)}%` +
      ` | max/trade: $${opts.maxTradeSize}` +
      ` | slippage: ${opts.slippage} tick(s)`
    );
  }

  const funder = opts.funderAddress ?? client.walletAddress;
  const sessionLog = new SessionLog({
    walletAddress: client.walletAddress,
    funderAddress: funder,
    configs: opts.traderAddresses.map((a) => ({
      traderAddress: a.toLowerCase(),
      budget: opts.budget,
      copyPct: opts.copyPct,
      maxTradeSize: opts.maxTradeSize,
      slippage: opts.slippage,
    })),
  });

  // Fetch trader profiles in the background — best-effort, non-blocking
  fetchTraderProfiles(client, opts.traderAddresses, sessionLog).catch((err) => {
    logger.warn(`Failed to fetch trader profiles: ${String(err)}`);
  });

  const stop = startPoller(store, client, sessionLog, {
    intervalMs: POLL_INTERVAL_MS,
    slippage: opts.slippage,
  });

  const shutdown = () => {
    sessionLog.finalize();
    client.settlement.stop();
    stop();
    store.reset();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

async function fetchTraderProfiles(
  client: PolyClient,
  addresses: string[],
  sessionLog: SessionLog
): Promise<void> {
  const profiles: TraderProfile[] = [];
  for (const addr of addresses) {
    const profile = await client.getTraderProfile(addr.toLowerCase());
    profiles.push({
      address: addr.toLowerCase(),
      pseudonym: profile?.pseudonym ?? "",
      bio: profile?.bio ?? "",
    });
  }
  sessionLog.setTraderProfiles(profiles);
  logger.debug(`Fetched profiles for ${profiles.length} trader(s)`);
}
