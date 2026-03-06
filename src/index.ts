#!/usr/bin/env node
import "dotenv/config";
import { Command } from "commander";
import { setupAccount } from "./commands/setupAccount";
import { copytrade } from "./commands/copytrade";

const program = new Command();

program
  .name("polybot")
  .description("Polymarket copytrading CLI bot")
  .version("1.0.0");

function requirePrivateKey(cliKey?: string): string {
  const privateKey = cliKey || process.env["PRIVATE_KEY"];
  if (!privateKey) {
    console.error("Error: PRIVATE_KEY not provided. Pass --private-key or set PRIVATE_KEY in .env");
    process.exit(1);
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(privateKey)) {
    console.error("Error: PRIVATE_KEY must be a 32-byte hex string (0x followed by 64 hex characters)");
    process.exit(1);
  }
  return privateKey;
}

// ── setup-account ─────────────────────────────────────────────────────────────

program
  .command("setup-account")
  .description("Initialize and validate your Polymarket account")
  .option("-k, --private-key <key>", "Wallet private key (overrides PRIVATE_KEY env)")
  .option("-f, --funder <address>", "Proxy wallet funder address (required for UI-created accounts)")
  .action(async (options: { privateKey?: string; funder?: string }) => {
    await setupAccount(requirePrivateKey(options.privateKey), options.funder ?? process.env["FUNDER_ADDRESS"]);
  });

// ── copytrade ─────────────────────────────────────────────────────────────────

program
  .command("copytrade <trader-address...>")
  .description("Mirror trades from one or more trader addresses")
  .option("-b, --budget <amount>", "Total USDC budget", parseFloat)
  .option("-p, --copy-pct <pct>", "% of each trade to mirror (1–100)", parseFloat)
  .option("-m, --max-trade <amount>", "Max USDC per trade", parseFloat)
  .option("-f, --funder <address>", "Proxy wallet funder address (required for UI-created accounts)")
  .option("-s, --slippage <ticks>", "Slippage buffer in ticks added to best ask (BUY) or subtracted from best bid (SELL)", (v: string) => parseInt(v, 10), 1)
  .action(async (traderAddresses: string[], options: { budget?: number; copyPct?: number; maxTrade?: number; funder?: string; slippage: number }) => {
    const privateKey = requirePrivateKey();
    const funderAddress = options.funder ?? process.env["FUNDER_ADDRESS"];

    const missing: string[] = [];
    if (options.budget === undefined) missing.push("--budget");
    if (options.copyPct === undefined) missing.push("--copy-pct");
    if (options.maxTrade === undefined) missing.push("--max-trade");
    if (missing.length > 0) {
      console.error(`Error: missing required options: ${missing.join(", ")}`);
      console.error("Usage: npm run copytrade -- <trader-address> --budget <amount> --copy-pct <pct> --max-trade <amount>");
      process.exit(1);
    }

    const budget = options.budget as number;
    const maxTrade = options.maxTrade as number;
    const copyPct = (options.copyPct as number) / 100;

    if (copyPct <= 0 || copyPct > 1) {
      console.error("Error: --copy-pct must be between 1 and 100");
      process.exit(1);
    }
    if (budget <= 0) {
      console.error("Error: --budget must be positive");
      process.exit(1);
    }
    if (maxTrade <= 0) {
      console.error("Error: --max-trade must be positive");
      process.exit(1);
    }
    if (!Number.isInteger(options.slippage) || options.slippage < 0) {
      console.error("Error: --slippage must be a non-negative integer");
      process.exit(1);
    }

    for (const addr of traderAddresses) {
      if (!/^0x[0-9a-fA-F]{40}$/.test(addr)) {
        console.error(`Error: invalid Ethereum address: ${addr}`);
        process.exit(1);
      }
    }

    await copytrade({
      privateKey,
      funderAddress,
      traderAddresses,
      budget,
      copyPct,
      maxTradeSize: maxTrade,
      slippage: options.slippage,
    });
  });

program.parse(process.argv);
