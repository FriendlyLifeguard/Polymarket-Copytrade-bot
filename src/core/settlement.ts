import type { ApiKeyCreds } from "@polymarket/clob-client";
import { logger } from "../utils/logger";
import { ChainFillListener, type ChainFillResult } from "./chain-listener";

const WS_USER_URL = "wss://ws-subscriptions-clob.polymarket.com/ws/user";
const PING_INTERVAL_MS = 10_000;
const RECONNECT_DELAY_MS = 3_000;
const FILL_TIMEOUT_MS = 10_000;

interface TradeEvent {
  event_type: "trade";
  id: string;
  taker_order_id: string;
  status: "MATCHED" | "MINED" | "CONFIRMED" | "RETRYING" | "FAILED";
  transaction_hash?: string;
  asset_id: string;
  market: string;
  side: "BUY" | "SELL";
  size: string;
  price: string;
}

interface OrderEvent {
  event_type: "order";
  id: string;               // order ID
  status: string;           // e.g. "MATCHED", "CANCELLED" (FAK remainder)
  original_size: string;    // shares
  size_matched: string;     // shares
  side: "BUY" | "SELL";
  price: string;
  asset_id: string;
}

interface FillInfo {
  originalSize: number;   // USDC (shares × price)
  sizeMatched: number;    // USDC (shares × price)
}

interface SettlementResult {
  txHash: string | null;
  failed: boolean;
  fill?: FillInfo;
}

type SettlementCallback = (txHash: string | null, failed: boolean, fill?: FillInfo) => void;

/**
 * Manages a persistent authenticated WebSocket connection to the Polymarket
 * User Channel. Provides push-based settlement notifications with fill info.
 *
 * Handles two event types:
 * - `order` events: carry size_matched / original_size for partial fill detection
 * - `trade` events: carry CONFIRMED/FAILED status + tx hash
 *
 * One instance is shared across all order executions.
 */
export class SettlementTracker {
  private creds: ApiKeyCreds;
  private ws: WebSocket | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;
  private chainListener: ChainFillListener | null = null;

  // orderId → callback registered by executor
  private pending = new Map<string, SettlementCallback>();
  // orderId → fill info from order events (arrives before/alongside trade CONFIRMED)
  private fills = new Map<string, FillInfo>();

  constructor(creds: ApiKeyCreds, opts?: { rpcUrl: string; walletAddress: string }) {
    this.creds = creds;
    if (opts) {
      this.chainListener = new ChainFillListener(opts.rpcUrl, opts.walletAddress);
    }
  }

  hasChainListener(): boolean {
    return this.chainListener !== null;
  }

  start(): void {
    this.connect();
    this.chainListener?.start();
  }

  stop(): void {
    this.stopped = true;
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.ws?.close();
    this.chainListener?.stop();
  }

  private watch(orderId: string, cb: SettlementCallback): void {
    this.pending.set(orderId, cb);
  }

  /**
   * Await fill info for an order. Races on-chain events (if RPC configured)
   * against WebSocket — first source to resolve wins. Returns null on timeout.
   */
  waitForFill(orderId: string): Promise<SettlementResult | null> {
    return new Promise((resolve) => {
      let resolved = false;

      const cleanup = () => {
        this.pending.delete(orderId);
        this.fills.delete(orderId);
        this.chainListener?.unwatch(orderId);
      };

      const timer = setTimeout(() => {
        if (resolved) return;
        resolved = true;
        cleanup();
        logger.debug(`[settlement] Timed out waiting for fill on order ${orderId.slice(0, 10)}…`);
        resolve(null);
      }, FILL_TIMEOUT_MS);

      // WebSocket source
      this.watch(orderId, (txHash, failed, fill) => {
        if (resolved) return;
        resolved = true;
        clearTimeout(timer);
        cleanup();
        resolve({ txHash, failed, fill });
      });

      // On-chain source (if available)
      if (this.chainListener) {
        this.chainListener.watch(orderId, (result: ChainFillResult) => {
          if (resolved) return;
          resolved = true;
          clearTimeout(timer);
          cleanup();
          resolve({
            txHash: result.txHash,
            failed: false,
            fill: { originalSize: result.filledUSDC, sizeMatched: result.filledUSDC },
          });
        });
      }
    });
  }

  private connect(): void {
    if (this.stopped) return;

    const ws = new WebSocket(WS_USER_URL);
    this.ws = ws;

    ws.onopen = () => {
      logger.debug("[settlement] User channel connected");

      ws.send(JSON.stringify({
        type: "user",
        auth: {
          apiKey: this.creds.key,
          secret: this.creds.secret,
          passphrase: this.creds.passphrase,
        },
      }));

      // Keep-alive: send PING every 10s per docs requirement
      this.pingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) ws.send("PING");
      }, PING_INTERVAL_MS);
    };

    ws.onmessage = (event) => {
      const raw = event.data as string;
      if (raw === "PONG") return;

      let msg: unknown;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }

      if (!Array.isArray(msg)) {
        this.handleEvent(msg as Record<string, unknown>);
        return;
      }
      for (const item of msg) {
        this.handleEvent(item as Record<string, unknown>);
      }
    };

    ws.onerror = (err) => {
      logger.debug(`[settlement] WebSocket error: ${String(err)}`);
    };

    ws.onclose = () => {
      if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
      if (!this.stopped) {
        logger.debug(`[settlement] Disconnected — reconnecting in ${RECONNECT_DELAY_MS / 1000}s`);
        setTimeout(() => this.connect(), RECONNECT_DELAY_MS);
      }
    };
  }

  private handleEvent(msg: Record<string, unknown>): void {
    const eventType = msg["event_type"];

    if (eventType === "order") {
      this.handleOrderEvent(msg as unknown as OrderEvent);
      return;
    }

    if (eventType === "trade") {
      this.handleTradeEvent(msg as unknown as TradeEvent);
      return;
    }
  }

  /**
   * Order events carry size_matched / original_size — used to detect partial fills
   * on FAK orders. We store the fill info and deliver it with the settlement callback.
   */
  private handleOrderEvent(event: OrderEvent): void {
    const orderId = event.id;
    if (!orderId || !this.pending.has(orderId)) return;

    const originalShares = parseFloat(event.original_size);
    const matchedShares = parseFloat(event.size_matched);
    const price = parseFloat(event.price);

    if (isNaN(originalShares) || isNaN(matchedShares)) return;

    // Convert shares to USDC. If price is missing/invalid, store raw shares
    // (better than dropping the fill entirely).
    const priceMult = (!isNaN(price) && price > 0) ? price : 1;
    const originalSize = originalShares * priceMult;
    const sizeMatched = matchedShares * priceMult;

    logger.debug(
      `[settlement] order ${orderId.slice(0, 10)}… fill: ${matchedShares}/${originalShares} shares` +
      ` @ ${price} = $${sizeMatched.toFixed(2)}/$${originalSize.toFixed(2)}` +
      ` (${event.status})`
    );

    // Update fill info — later events may have more accurate/final numbers
    this.fills.set(orderId, { originalSize, sizeMatched });
  }

  private handleTradeEvent(event: TradeEvent): void {
    const orderId = event.taker_order_id;
    if (!orderId) return;

    const cb = this.pending.get(orderId);
    if (!cb) return;

    logger.debug(`[settlement] order ${orderId.slice(0, 10)}… status: ${event.status}`);

    if (event.status === "CONFIRMED") {
      this.pending.delete(orderId);
      const txHash = event.transaction_hash ?? null;
      const fill = this.fills.get(orderId);
      this.fills.delete(orderId);
      cb(txHash, false, fill);
    } else if (event.status === "FAILED") {
      this.pending.delete(orderId);
      const fill = this.fills.get(orderId);
      this.fills.delete(orderId);
      cb(null, true, fill);
    }
    // MATCHED / MINED / RETRYING — still in-flight, keep waiting
  }
}
