import { PolyClient } from "../core/client";
import { Store } from "../state/store";
import { withRetry } from "../utils/retry";
import { logger } from "../utils/logger";

export async function setupAccount(privateKey: string, funderAddress?: string): Promise<void> {
  logger.info("Initializing Polymarket account…");

  let client: PolyClient;
  try {
    client = await withRetry(
      () => PolyClient.create(privateKey, funderAddress),
      "PolyClient.create"
    );
  } catch (err) {
    logger.error(`Failed to initialize client: ${String(err)}`);
    process.exit(1);
  }

  logger.info("Verifying connection…");

  try {
    await withRetry(() => client.ping(), "ping");
  } catch (err) {
    logger.error(`Connection check failed: ${String(err)}`);
    process.exit(1);
  }

  const store = new Store();
  store.setWalletAddress(client.walletAddress);

  logger.info(`Account setup complete. Wallet: ${client.walletAddress}`);
  logger.info("You can now run: npm run copytrade -- <trader-address> --budget <amount> --copy-pct <pct> --max-trade <amount>");
}
