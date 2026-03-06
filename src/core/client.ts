import { ethers } from "ethers";
import {
  ClobClient,
  Chain,
  Side,
  OrderType,
  SignatureType,
  type Trade,
  type UserMarketOrder,
  type ApiKeyCreds,
  type ClobSigner,
  type TickSize,
} from "@polymarket/clob-client";
import { logger } from "../utils/logger";
import { SettlementTracker } from "./settlement";

const POLYMARKET_HOST = "https://clob.polymarket.com";

// Data API — public, unauthenticated; /activity endpoint for trade ingestion
const DATA_API_HOST = "https://data-api.polymarket.com";

const CHAIN_ID = Chain.POLYGON; // 137

export interface OrderResult {
  orderId: string | null;
  status: string;
  txHash: string | null; // populated immediately if order matched on submission
}

// Shape returned by data-api.polymarket.com/activity (verified against OpenAPI spec)
// Only fields we actually use are typed here.
interface DataApiActivity {
  type: string;              // "TRADE", "SPLIT", "MERGE", "REDEEM", etc.
  side: "BUY" | "SELL";
  asset: string;             // token ID (conditional token)
  conditionId: string;       // market / condition ID
  size: number;              // share count
  usdcSize: number;          // USDC value of the trade
  price: number;
  timestamp: number;         // unix seconds
  transactionHash: string;
  title: string;
  outcome: string;
  eventSlug: string;
}

// USDC.e on Polygon
const USDC_ADDRESS = "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174";
const ERC20_BALANCE_ABI = ["function balanceOf(address) view returns (uint256)"];

export class PolyClient {
  private clob: ClobClient;
  public readonly walletAddress: string;
  public readonly funderAddress: string;
  public readonly settlement: SettlementTracker;

  private constructor(clob: ClobClient, walletAddress: string, funderAddress: string, creds: ApiKeyCreds) {
    this.clob = clob;
    this.walletAddress = walletAddress;
    this.funderAddress = funderAddress;
    const rpcUrl = process.env["POLYGON_RPC_URL"];
    // On-chain maker is the funder/proxy address (the address that owns positions),
    // not the EOA signer. Use funderAddress for the event filter.
    this.settlement = new SettlementTracker(creds, rpcUrl ? { rpcUrl, walletAddress: funderAddress } : undefined);
  }

  // ── Factory ──────────────────────────────────────────────────────────────────

  /**
   * Creates a fully-authenticated PolyClient.
   *
   * Always uses POLY_PROXY (signature type 1) per Polymarket's quickstart docs.
   * funderAddress is the proxy wallet address shown on polymarket.com/profile.
   * Falls back to signer.address only if not provided (raw EOA wallets).
   */
  static async create(privateKey: string, funderAddress?: string): Promise<PolyClient> {
    const wallet = new ethers.Wallet(privateKey);
    const signer = wallet as unknown as ClobSigner;
    const funder = funderAddress ?? wallet.address;

    // Step 1: L1-only client to derive API keys
    const unauthClient = new ClobClient(POLYMARKET_HOST, CHAIN_ID, signer, undefined, SignatureType.POLY_PROXY, funder);
    let creds: ApiKeyCreds;
    try {
      creds = await unauthClient.createOrDeriveApiKey();
    } catch (err) {
      throw new Error(`Failed to derive API credentials: ${String(err)}`);
    }

    logger.debug(`API key derived for ${wallet.address} (funder=${funder})`);

    // Step 2: Full client with both signer (L1) and creds (L2) — required for order submission
    const authClient = new ClobClient(
      POLYMARKET_HOST,
      CHAIN_ID,
      signer,
      creds,
      SignatureType.POLY_PROXY,
      funder
    );

    return new PolyClient(authClient, wallet.address, funder, creds);
  }

  // ── Health check ─────────────────────────────────────────────────────────────

  async ping(): Promise<boolean> {
    const result = await this.clob.getOk();
    // Endpoint returns the string "OK" directly
    return result === "OK" || !!result;
  }

  // ── Balance check ──────────────────────────────────────────────────────────

  /**
   * Fetch USDC.e balance for the funder/proxy wallet on Polygon.
   * Requires POLYGON_RPC_URL to be set. Returns null if unavailable.
   */
  async getUSDCBalance(): Promise<number | null> {
    const rpcUrl = process.env["POLYGON_RPC_URL"];
    if (!rpcUrl) return null;
    let provider: ethers.providers.BaseProvider;
    try {
      if (rpcUrl.startsWith("wss://")) {
        provider = new ethers.providers.WebSocketProvider(rpcUrl, { chainId: 137, name: "polygon" });
      } else {
        provider = new ethers.providers.StaticJsonRpcProvider(rpcUrl, { chainId: 137, name: "polygon" });
      }
      const usdc = new ethers.Contract(USDC_ADDRESS, ERC20_BALANCE_ABI, provider);
      const balance: ethers.BigNumber = await usdc.balanceOf(this.funderAddress);
      // Clean up WebSocket provider after one-shot call
      if (provider instanceof ethers.providers.WebSocketProvider) {
        provider.destroy();
      }
      return parseFloat(ethers.utils.formatUnits(balance, 6));
    } catch {
      return null;
    }
  }

  // ── Trader profiles ─────────────────────────────────────────────────────────

  async getTraderProfile(address: string): Promise<{ pseudonym: string; bio: string } | null> {
    try {
      const url = `${DATA_API_HOST}/activity?user=${address}&limit=1`;
      const resp = await fetch(url, { headers: { Accept: "application/json" } });
      if (!resp.ok) return null;
      const data = await resp.json() as Record<string, unknown>[];
      if (!Array.isArray(data) || data.length === 0) return null;
      const entry = data[0];
      return {
        pseudonym: String(entry["pseudonym"] ?? ""),
        bio: String(entry["bio"] ?? ""),
      };
    } catch {
      return null;
    }
  }

  // ── Trade ingestion ───────────────────────────────────────────────────────────

  /**
   * Fetch trades for a trader address via the Data API /activity endpoint.
   * Filters to type=TRADE only, sorted oldest-first via sortDirection=ASC.
   * Uses `start` param for server-side timestamp filtering (unix seconds).
   *
   * Returns empty array when afterTimestamp is null (first-run guard —
   * the cursor is set in copytrade.ts before the first poll).
   */
  async getTradesForAddress(
    address: string,
    afterTimestamp: number | null
  ): Promise<Trade[]> {
    if (afterTimestamp === null) {
      logger.debug(`[${address.slice(0, 8)}…] No cursor set — skipping poll`);
      return [];
    }

    const PAGE_SIZE = 100; // /activity supports up to 500
    const startTs = Math.floor(afterTimestamp / 1000); // cursor is ms, API wants seconds
    const allRaw: DataApiActivity[] = [];
    let offset = 0;

    while (true) {
      const url =
        `${DATA_API_HOST}/activity?user=${address}` +
        `&type=TRADE&start=${startTs}&sortBy=TIMESTAMP&sortDirection=ASC` +
        `&limit=${PAGE_SIZE}&offset=${offset}`;

      const resp = await fetch(url, { headers: { Accept: "application/json" } });

      if (!resp.ok) {
        throw new Error(
          `Data API ${resp.status} ${resp.statusText} — GET ${url}`
        );
      }

      const data = (await resp.json()) as DataApiActivity[];
      const page: DataApiActivity[] = Array.isArray(data) ? data : [];

      allRaw.push(...page);

      if (page.length < PAGE_SIZE) break; // last page
      offset += PAGE_SIZE;
    }

    if (allRaw.length === 0) return [];

    // `start` is inclusive on the server, so drop any trade exactly at the
    // cursor boundary that we already processed.
    const newTrades = allRaw.filter(
      (t) => t.timestamp * 1000 > afterTimestamp
    );

    if (newTrades.length === 0) return [];

    // Already sorted ASC by server, but ensure stability
    newTrades.sort((a, b) => a.timestamp - b.timestamp);

    // Map to the shape expected by executor.
    // id: composite of txHash+asset+side — unique per position leg within a tx.
    // Extra fields (title, outcome, eventSlug, usdcSize) carried for rich logging.
    return newTrades.map((t) => ({
      id: `${t.transactionHash}:${t.asset}:${t.side}`,
      market: t.conditionId,
      asset_id: t.asset,
      side: t.side,
      size: String(t.size),
      price: String(t.price),
      match_time: String(t.timestamp * 1000), // ms string for executor
      taker_order_id: t.transactionHash,
      transaction_hash: t.transactionHash,
      // extra context for logging
      outcome: t.outcome,
      title: t.title,
      event_slug: t.eventSlug,
      usdc_size: t.usdcSize,
    })) as unknown as Trade[];
  }

  // ── Order execution ───────────────────────────────────────────────────────────

  /**
   * Submit a FAK order via the CLOB using the live orderbook for pricing.
   *
   * Strategy: fetch the orderbook, read best_ask (for BUY) or best_bid (for SELL),
   * add a small buffer (1 tick) to ensure we cross the spread and fill immediately.
   * FAK fills what's available and kills the rest — no stale resting orders.
   *
   * The /book endpoint returns tick_size, neg_risk, and min_order_size in one call,
   * replacing the need for separate getMarket() and getMidpoint() calls.
   *
   * For BUY:  `amount` is USDC to spend.
   * For SELL: `amount` is shares to sell.
   *
   * Throws on API-level errors or if no liquidity exists.
   */
  async submitMarketOrder(
    tokenId: string,
    _conditionId: string,
    side: "BUY" | "SELL",
    amount: number,
    slippage: number = 1
  ): Promise<OrderResult> {
    const book = await this.clob.getOrderBook(tokenId) as unknown as {
      market: string;
      bids: { price: string; size: string }[];
      asks: { price: string; size: string }[];
      tick_size: string;
      neg_risk: boolean;
      min_order_size: string;
    };

    const tickSize = book.tick_size as TickSize;
    const negRisk = book.neg_risk;
    const tick = parseFloat(book.tick_size);

    let bestPrice: number;
    if (side === "BUY") {
      if (!book.asks || book.asks.length === 0) {
        throw new Error(`No asks on orderbook for token ${tokenId} — cannot BUY`);
      }
      bestPrice = parseFloat(book.asks[0].price);
    } else {
      if (!book.bids || book.bids.length === 0) {
        throw new Error(`No bids on orderbook for token ${tokenId} — cannot SELL`);
      }
      bestPrice = parseFloat(book.bids[0].price);
    }

    if (!bestPrice || isNaN(bestPrice) || bestPrice <= 0 || bestPrice >= 1) {
      throw new Error(`Invalid best price for token ${tokenId} (got: ${bestPrice})`);
    }

    // Add slippage buffer (in ticks) to cross the spread and ensure fill.
    // BUY: best_ask + (slippage * tick) — willing to pay above best ask
    // SELL: best_bid - (slippage * tick) — willing to accept below best bid
    const buffer = slippage * tick;
    const price = side === "BUY"
      ? Math.round((bestPrice + buffer) * 1e8) / 1e8
      : Math.round((bestPrice - buffer) * 1e8) / 1e8;

    // Clamp to valid range (0, 1)
    const clampedPrice = Math.min(Math.max(price, tick), 1 - tick);

    logger.debug(`[order] tokenId=${tokenId} side=${side} amount=${amount} best=${bestPrice} price=${clampedPrice} tickSize=${tickSize} negRisk=${negRisk}`);

    const order: UserMarketOrder = {
      tokenID: tokenId,
      side: side === "BUY" ? Side.BUY : Side.SELL,
      amount,
      price: clampedPrice,
      orderType: OrderType.FAK,
    };

    const response = (await this.clob.createAndPostMarketOrder(
      order,
      { tickSize, negRisk },
      OrderType.FAK   // must be passed here — default is FOK
    )) as Record<string, unknown>;

    logger.debug(`Order response: ${JSON.stringify(response)}`);

    // Surface API-level rejections as thrown errors.
    // The SDK may swallow HTTP 4xx and return the error response as the result.
    if (response?.["success"] === false || response?.["error"] || (typeof response?.["status"] === "number" && (response["status"] as number) >= 400)) {
      const msg = String(response?.["error"] || response?.["errorMsg"] || "order rejected by API");
      throw new Error(`Order rejected: ${msg}`);
    }

    const orderId: string | null =
      String(
        response?.["orderID"] ?? response?.["order_id"] ?? response?.["id"] ?? ""
      ) || null;

    const status: string = String(
      response?.["status"] ?? (orderId ? "submitted" : "unknown")
    );

    // For immediately-matched orders, the tx hash may already be in the response
    const hashes = response?.["transactionsHashes"];
    const txHash: string | null =
      Array.isArray(hashes) && hashes.length > 0 ? String(hashes[0]) : null;

    return { orderId, status, txHash };
  }

  // ── Order status (REST fallback) ────────────────────────────────────────────

  /**
   * Check order status via REST API. Used as fallback when the WebSocket
   * doesn't deliver fill info within the timeout window.
   * Returns the filled size or null if the order can't be found / hasn't filled.
   */
  async getOrderFillSize(orderId: string): Promise<{ filledUSDC: number; txHash: string | null } | null> {
    try {
      const order = await this.clob.getOrder(orderId) as unknown as Record<string, unknown>;
      if (!order) return null;

      const sizeMatched = parseFloat(String(order["size_matched"] ?? "0"));
      if (isNaN(sizeMatched) || sizeMatched <= 0) return null;

      // size_matched is in shares. Convert to USDC using the order's price.
      const price = parseFloat(String(order["price"] ?? "0"));
      const filledUSDC = (!isNaN(price) && price > 0) ? sizeMatched * price : sizeMatched;

      // Extract tx hash if available
      const hashes = order["transactionsHashes"];
      const txHash: string | null =
        Array.isArray(hashes) && hashes.length > 0 ? String(hashes[0]) : null;

      return { filledUSDC, txHash };
    } catch {
      return null;
    }
  }

}
