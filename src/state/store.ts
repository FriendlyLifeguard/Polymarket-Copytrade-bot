import fs from "fs";
import path from "path";
import { logger } from "../utils/logger";

// ── Types ─────────────────────────────────────────────────────────────────────

export interface TraderConfig {
  address: string;
  budget: number;
  copyPct: number;        // 0–1  (e.g. 0.1 = 10%)
  maxTradeSize: number;
  slippage: number;       // ticks added/subtracted from best price
  spentBudget: number;
  active: boolean;
  mirrorSells: boolean;
  lastTradeTs: number | null; // unix ms cursor
}

export interface ExecutedTrade {
  id: string;             // source trade ID
  traderAddress: string;
  marketId: string;
  tokenId: string;
  side: "BUY" | "SELL";
  sourceSize: number;     // shares observed from source trader
  sourceUsdcValue: number; // USDC value from /activity API (or computed shares×price)
  mirroredSize: number;   // actual USDC filled (BUY) or shares sold (SELL)
  price: number;
  outcome: string;        // market outcome (e.g. "Yes", "No")
  title: string;          // market title
  orderId: string | null;
  txHash: string | null;
  executedAt: number;     // unix ms
}

export interface AppState {
  walletAddress: string | null;
  traders: Record<string, TraderConfig>; // keyed by lowercase address
  trades: ExecutedTrade[];
}

// ── Store ─────────────────────────────────────────────────────────────────────

const DEFAULT_STATE_PATH = path.join(
  __dirname,
  "..",
  "..",
  "state.json"
);

export class Store {
  private filePath: string;
  private state: AppState;
  // O(1) lookup index for trade deduplication, built from trades[] on load
  private tradeIds: Set<string>;

  constructor(filePath?: string) {
    this.filePath = filePath ?? process.env["STATE_FILE"] ?? DEFAULT_STATE_PATH;
    this.state = this.load();
    this.tradeIds = new Set(this.state.trades.map((t) => t.id));
  }

  /** Whether the state file exists on disk. */
  exists(): boolean {
    return fs.existsSync(this.filePath);
  }

  private load(): AppState {
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, "utf-8");
        return JSON.parse(raw) as AppState;
      }
    } catch (err) {
      logger.warn(`Could not read state file, starting fresh: ${String(err)}`);
    }
    return { walletAddress: null, traders: {}, trades: [] };
  }

  save(): void {
    const dir = path.dirname(this.filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    // Atomic write: write to temp file then rename.
    // Prevents state corruption if the process crashes mid-write.
    const tmp = this.filePath + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), "utf-8");
    fs.renameSync(tmp, this.filePath);
  }

  // ── Wallet ───────────────────────────────────────────────────────────────────

  getWalletAddress(): string | null {
    return this.state.walletAddress;
  }

  setWalletAddress(address: string): void {
    this.state.walletAddress = address;
    this.save();
  }

  // ── Traders ──────────────────────────────────────────────────────────────────

  getTrader(address: string): TraderConfig | undefined {
    return this.state.traders[address.toLowerCase()];
  }

  getAllTraders(): TraderConfig[] {
    return Object.values(this.state.traders);
  }

  upsertTrader(cfg: TraderConfig): void {
    this.state.traders[cfg.address.toLowerCase()] = cfg;
    this.save();
  }

  updateTraderCursor(address: string, ts: number): void {
    const t = this.state.traders[address.toLowerCase()];
    if (t) {
      t.lastTradeTs = ts;
      this.save();
    }
  }

  spendBudget(address: string, amount: number): void {
    const t = this.state.traders[address.toLowerCase()];
    if (t) {
      t.spentBudget += amount;
      this.save();
    }
  }

  remainingBudget(address: string): number {
    const t = this.state.traders[address.toLowerCase()];
    if (!t) return 0;
    return Math.max(0, t.budget - t.spentBudget);
  }

  // ── Trades ───────────────────────────────────────────────────────────────────

  hasExecutedTrade(sourceTradeId: string): boolean {
    return this.tradeIds.has(sourceTradeId);
  }

  recordTrade(trade: ExecutedTrade): void {
    this.state.trades.push(trade);
    this.tradeIds.add(trade.id);
    this.save();
  }

  /** Wipe all trader configs and trades, keeping only walletAddress. */
  reset(): void {
    this.state.traders = {};
    this.state.trades = [];
    this.tradeIds.clear();
    this.save();
  }

}
