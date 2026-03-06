import fs from "fs";
import path from "path";
import type { ExecutedTrade } from "./store";

interface SessionConfig {
  traderAddress: string;
  budget: number;
  copyPct: number;
  maxTradeSize: number;
  slippage: number;
}

export interface TraderProfile {
  address: string;
  pseudonym: string;
  bio: string;
}

interface SessionData {
  summary: {
    session: string;
    startedAt: string;
    endedAt: string | null;
    duration: string | null;
    totalTrades: number;
    totalSpent: string;
    budgetRemaining: string;
  };
  account: {
    wallet: string;
    funder: string;
  };
  config: {
    trader: string;
    budget: string;
    copyPct: string;
    maxTradeSize: string;
    slippage: string;
  }[];
  traders: TraderProfile[];
  trades: {
    time: string;
    market: string;
    outcome: string;
    side: "BUY" | "SELL";
    sourceAmount: string;
    mirroredAmount: string;
    price: string;
    orderId: string | null;
    polygonscan: string | null;
  }[];
}

const SESSIONS_DIR = path.join(__dirname, "..", "..", "sessions");

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

function fmtTimestamp(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function fmtDuration(ms: number): string {
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function fmtDollars(n: number): string {
  return `$${n.toFixed(2)}`;
}

/**
 * Records a per-session JSON file with user info, config, and trade history.
 * Each `copytrade` invocation creates a new session file.
 */
export class SessionLog {
  private filePath: string;
  private data: SessionData;
  private startTime: Date;
  private rawTotalSpent: number = 0;
  private rawConfigs: SessionConfig[];

  constructor(opts: {
    walletAddress: string;
    funderAddress: string;
    configs: SessionConfig[];
  }) {
    const now = new Date();
    this.startTime = now;
    this.rawConfigs = opts.configs;

    const sessionTag = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;

    this.data = {
      summary: {
        session: sessionTag,
        startedAt: fmtTimestamp(now),
        endedAt: null,
        duration: null,
        totalTrades: 0,
        totalSpent: "$0.00",
        budgetRemaining: fmtDollars(opts.configs.reduce((sum, c) => sum + c.budget, 0)),
      },
      account: {
        wallet: opts.walletAddress,
        funder: opts.funderAddress,
      },
      config: opts.configs.map((c) => ({
        trader: c.traderAddress,
        budget: fmtDollars(c.budget),
        copyPct: `${(c.copyPct * 100).toFixed(0)}%`,
        maxTradeSize: fmtDollars(c.maxTradeSize),
        slippage: `${c.slippage} tick${c.slippage !== 1 ? "s" : ""}`,
      })),
      traders: [],
      trades: [],
    };

    if (!fs.existsSync(SESSIONS_DIR)) {
      fs.mkdirSync(SESSIONS_DIR, { recursive: true });
    }

    this.filePath = path.join(SESSIONS_DIR, `${sessionTag}.json`);
    this.save();
  }

  recordTrade(trade: ExecutedTrade): void {
    this.data.trades.push({
      time: fmtTimestamp(new Date(trade.executedAt)),
      market: trade.title,
      outcome: trade.outcome,
      side: trade.side,
      sourceAmount: fmtDollars(trade.sourceUsdcValue),
      mirroredAmount: fmtDollars(trade.mirroredSize),
      price: fmtDollars(trade.price),
      orderId: trade.orderId,
      polygonscan: trade.txHash ? `https://polygonscan.com/tx/${trade.txHash}` : null,
    });
    this.data.summary.totalTrades = this.data.trades.length;
    if (trade.side === "BUY") {
      this.rawTotalSpent += trade.mirroredSize;
    }
    this.data.summary.totalSpent = fmtDollars(this.rawTotalSpent);
    const totalBudget = this.rawConfigs.reduce((sum, c) => sum + c.budget, 0);
    this.data.summary.budgetRemaining = fmtDollars(totalBudget - this.rawTotalSpent);
    this.save();
  }

  setTraderProfiles(profiles: TraderProfile[]): void {
    this.data.traders = profiles;
    this.save();
  }

  finalize(): void {
    const end = new Date();
    this.data.summary.endedAt = fmtTimestamp(end);
    this.data.summary.duration = fmtDuration(end.getTime() - this.startTime.getTime());
    this.save();
  }

  private save(): void {
    const tmp = this.filePath + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), "utf-8");
    fs.renameSync(tmp, this.filePath);
  }
}
