import { ethers } from "ethers";
import { logger } from "../utils/logger";

export interface ChainFillResult {
  txHash: string;
  filledUSDC: number;
}

type ChainFillCallback = (result: ChainFillResult) => void;

const ORDER_FILLED_ABI = [
  "event OrderFilled(bytes32 indexed orderHash, address indexed maker, address indexed taker, uint256 makerAssetId, uint256 takerAssetId, uint256 makerAmountFilled, uint256 takerAmountFilled, uint256 fee)",
];

const CTF_EXCHANGE = "0x4bFb41d5B3570DeFd03C39a9A4D8dE6Bd8B8982E";
const NEG_RISK_EXCHANGE = "0xC5d563A36AE78145C45a50134d48A1215220f80a";

interface PendingEntry {
  callback: ChainFillCallback;
  processing: boolean;
}

/**
 * Listens for on-chain OrderFilled events on Polygon to detect fills
 * faster than the Polymarket WebSocket (~2-3s vs 5-10s).
 */
export class ChainFillListener {
  private rpcUrl: string;
  private walletAddress: string;
  private provider: ethers.providers.BaseProvider | null = null;
  private contracts: ethers.Contract[] = [];
  private pending = new Map<string, PendingEntry>();

  constructor(rpcUrl: string, walletAddress: string) {
    this.rpcUrl = rpcUrl;
    this.walletAddress = walletAddress;
  }

  start(): void {
    const isWss = this.rpcUrl.startsWith("wss://");

    if (isWss) {
      const wsProvider = new ethers.providers.WebSocketProvider(this.rpcUrl, { chainId: 137, name: "polygon" });
      // Reconnect on WebSocket disconnect
      wsProvider._websocket.on("close", () => {
        if (this.provider === null) return; // already stopped
        logger.warn("[chain] WebSocket RPC disconnected — reconnecting in 3s");
        this.stop();
        setTimeout(() => this.start(), 3000);
      });
      this.provider = wsProvider;
      logger.debug("[chain] Using WebSocket RPC for real-time events");
    } else {
      this.provider = new ethers.providers.StaticJsonRpcProvider(this.rpcUrl, { chainId: 137, name: "polygon" });
      logger.debug("[chain] Using HTTP RPC (polling for events)");
    }

    const iface = new ethers.utils.Interface(ORDER_FILLED_ABI);

    for (const addr of [CTF_EXCHANGE, NEG_RISK_EXCHANGE]) {
      const contract = new ethers.Contract(addr, ORDER_FILLED_ABI, this.provider);
      // Filter: all fills where our wallet is the maker
      const filter = contract.filters.OrderFilled(null, this.walletAddress, null);
      contract.on(filter, (...args: unknown[]) => {
        // ethers v5 passes named args + event object as last arg
        const event = args[args.length - 1] as ethers.Event;
        const parsed = iface.parseLog({ topics: event.topics, data: event.data });
        this.onOrderFilled(parsed.args, event, iface);
      });
      this.contracts.push(contract);
    }

    logger.debug(`[chain] Listening for OrderFilled events on Polygon (maker=${this.walletAddress.slice(0, 10)}…)`);
  }

  stop(): void {
    for (const contract of this.contracts) {
      contract.removeAllListeners();
    }
    this.contracts = [];
    if (this.provider) {
      this.provider.removeAllListeners();
      // WebSocketProvider needs explicit destroy to close the socket
      if (this.provider instanceof ethers.providers.WebSocketProvider) {
        this.provider.destroy();
      }
      this.provider = null;
    }
    this.pending.clear();
  }

  watch(orderId: string, callback: ChainFillCallback): void {
    this.pending.set(orderId, { callback, processing: false });
  }

  unwatch(orderId: string): void {
    this.pending.delete(orderId);
  }

  private async onOrderFilled(
    args: ethers.utils.Result,
    event: ethers.Event,
    iface: ethers.utils.Interface
  ): Promise<void> {
    const orderHash: string = args.orderHash;
    const entry = this.pending.get(orderHash);
    if (!entry) return;
    if (entry.processing) return;
    entry.processing = true;

    try {
      const receipt = await this.provider!.getTransactionReceipt(event.transactionHash);

      let totalUSDC = 0;

      for (const log of receipt.logs) {
        let parsed: ethers.utils.LogDescription;
        try {
          parsed = iface.parseLog(log);
        } catch {
          continue;
        }
        if (parsed.name !== "OrderFilled") continue;
        if (parsed.args.orderHash !== orderHash) continue;

        // makerAssetId === 0 means BUY (maker gives USDC)
        // takerAssetId === 0 means SELL (maker receives USDC)
        // Use formatUnits to avoid BigNumber.toNumber() overflow on large amounts
        if (parsed.args.makerAssetId.eq(0)) {
          totalUSDC += parseFloat(ethers.utils.formatUnits(parsed.args.makerAmountFilled, 6));
        } else {
          totalUSDC += parseFloat(ethers.utils.formatUnits(parsed.args.takerAmountFilled, 6));
        }
      }

      this.pending.delete(orderHash);

      logger.debug(
        `[chain] OrderFilled ${orderHash.slice(0, 10)}… — $${totalUSDC.toFixed(2)} USDC in tx ${event.transactionHash.slice(0, 10)}…`
      );

      entry.callback({
        txHash: event.transactionHash,
        filledUSDC: totalUSDC,
      });
    } catch (err) {
      // Reset processing flag so a subsequent event can retry
      entry.processing = false;
      logger.debug(`[chain] Error processing fill for ${orderHash.slice(0, 10)}…: ${String(err)}`);
    }
  }
}
