# Polymarket Copytrading Bot

Mirrors trades from target wallets on Polymarket automatically.

## Setup

```bash
npm install
cp .env.example .env
```

Edit `.env`:

```env
PRIVATE_KEY=0xyour_private_key_here
FUNDER_ADDRESS=0xyour_proxy_wallet_address
POLYGON_RPC_URL=YOUR_POLYGON_WSS_URL
```

## Commands

**Validate your wallet:**

You can either include your private key in the .env file and run:

```bash
npm run setup-account
```

Or include it directly within the CLI by running:

```bash
npm run setup-account -- --private-key 0xYOUR_PRIVATE_KEY
```

## CopyTrading

Once you finished setting up your account, you can start Copytrading by using the available flags for your needs.

**Flags**

- `-b, --budget <amount>`: Total USDC budget
- `-p, --copy-pct <pct>`: % of each trade to mirror (1-100) 
- `-m, --max-trade <amount>`: Max USDC per individual trade 
- `-s, --slippage <ticks>`: Ticks of slippage from best price (Defaults to 1)

**Example:**

For this particular example, it tracks `0x3f72a614fef9961f6386b7c4296f6f255b692a99` address with a total budget of 5 USDC with 100% mirroring in size for each observed trade. Each copytrade will have maximum value of 1 USDC and slippage is set to 3 ticks.

```bash
npm run copytrade -- 0x3f72a614fef9961f6386b7c4296f6f255b692a99 --budget 5 --copy-pct 100 --max-trade 1 --slippage 3

> polymarket-copybot@1.0.0 copytrade
> ts-node src/index.ts copytrade 0x3f72a614fef9961f6386b7c4296f6f255b692a99 --budget 5 --copy-pct 100 --max-trade 1 --slippage 3

[00:10:50] info: Connecting to Polymarket…
[00:10:51] info: Connected as: 0x6f72…7147 (funder: 0xfbEE…c346)
[00:10:52] info: Funder wallet USDC.e balance: $10.03
[00:10:52] info: Watching: 0x3f72a614fef9961f6386b7c4296f6f255b692a99 | budget: $5 ($5.00 remaining) | copy: 100.0% | max/trade: $1 | slippage: 3 tick(s)
[00:10:52] info: Polling every 1s
[00:11:35] info: [0x3f72a6…] Detected BUY: "Will Balendra “Balen” Shah be the next Prime Minister of Nepal?" — Yes | token: 6763624856… | source: 2.12765 shares @ $0.94 ($2.00) | mirroring: $1 USDC | capped by maxTradeSize (1) | event: next-prime-minister-of-nepal
[00:11:36] info: [0x3f72a6…] Order submitted — id: 0x9266db87c6024644adc64a89d7af5444928ae84468122f396c95bc6cf23ad1c0, status: matched
[00:11:39] info: [0x3f72a6…] Confirmed: https://polygonscan.com/tx/0xb96618b4babc2cdb0615da7154a66d62a208d6f07929eb623f9ebef1e5548752
[00:11:39] info: [0x3f72a6…] Budget remaining: $4.00 / $5
[00:11:41] info: [0x3f72a6…] Detected BUY: "Will Balendra “Balen” Shah be the next Prime Minister of Nepal?" — Yes | token: 6763624856… | source: 2.12765 shares @ $0.94 ($2.00) | mirroring: $1 USDC | capped by maxTradeSize (1) | event: next-prime-minister-of-nepal
[00:11:42] info: [0x3f72a6…] Order submitted — id: 0xb0a9ffa126502bc4790a9975d0d2ad7e6a31dd5b1a484419f20e30c06a35cc98, status: matched
[00:11:46] info: [0x3f72a6…] Confirmed: https://polygonscan.com/tx/0xf65068ce4f954e0baec5f89f448bf780948590b700ad6abef4b23cd41b775738
[00:11:46] info: [0x3f72a6…] Budget remaining: $3.00 / $5
[00:11:48] info: [0x3f72a6…] Detected BUY: "Will Balendra “Balen” Shah be the next Prime Minister of Nepal?" — Yes | token: 6763624856… | source: 2.12765 shares @ $0.94 ($2.00) | mirroring: $1 USDC | capped by maxTradeSize (1) | event: next-prime-minister-of-nepal
[00:11:49] info: [0x3f72a6…] Order submitted — id: 0x2204751683edc8db6a89ad1a881fc646834c1d499bbbe090e02998c0492e5b39, status: matched
[00:11:54] info: [0x3f72a6…] Confirmed: https://polygonscan.com/tx/0xcfa74c07a080dc3373ec6b96aee4acb1f1fa564227e90c3dc18228114f218f8b
[00:11:54] info: [0x3f72a6…] Budget remaining: $2.00 / $5
^C[00:16:25] info: Poller stopped. State persisted
```

## Project Structure

```
src/
├── index.ts              CLI entry point, input validation
├── commands/
│   ├── setupAccount.ts   Wallet auth + API connectivity check
│   └── copytrade.ts      Initializes traders, starts poller + WebSocket
├── core/
│   ├── client.ts         CLOB auth, trade fetching, orderbook-based order submission
│   ├── settlement.ts     WebSocket fill tracking + trade settlement
│   ├── chain-listener.ts On-chain OrderFilled event listener (optional, needs POLYGON_RPC_URL)
│   ├── poller.ts         1s poll loop, parallel per-trader
│   ├── sizer.ts          Trade sizing (copyPct / maxTradeSize / budget caps)
│   └── executor.ts       Per-trade execution: dedup, size, submit, await fill, record
├── state/
│   ├── store.ts          JSON persistence with atomic writes + dedup index
│   └── session-log.ts    Per-session trade log with summary stats
└── utils/
    ├── logger.ts         Console + JSON file logging (Winston)
    └── retry.ts          Exponential backoff retry
```

## State

Bot state persists in `state.json` (per-trader budgets, cursors, trade history). Restarting resumes where it left off. To reset: `rm state.json`.

## Copytrade Session Logging

After each copytrading session, it will save the user's configuration and all of its successful trades as a JSON file under `sessions` folder.

**Example** 
```
{
  "summary": {
    "session": "2026-03-05_23-14-57",
    "startedAt": "2026-03-05 23:14:57",
    "endedAt": "2026-03-05 23:17:57",
    "duration": "2m 59s",
    "totalTrades": 2,
    "totalSpent": "$2.00",
    "budgetRemaining": "$3.00"
  },
  "account": {
    "wallet": "0x6f7278037a434C18961B7AaDCA5F2d2306172147",
    "funder": "0xfbEE8195ee8A67A5dd691C0A66E9A1e201D8C346"
  },
  "config": [
    {
      "trader": "0x3f72a614fef9961f6386b7c4296f6f255b692a99",
      "budget": "$5.00",
      "copyPct": "100%",
      "maxTradeSize": "$1.00",
      "slippage": "3 ticks"
    }
  ],
  "traders": [
    {
      "address": "0x3f72a614fef9961f6386b7c4296f6f255b692a99",
      "pseudonym": "Dreary-Ethics",
      "bio": ""
    }
  ],
  "trades": [
    {
      "time": "2026-03-05 23:17:44",
      "market": "Will Balendra “Balen” Shah be the next Prime Minister of Nepal?",
      "outcome": "Yes",
      "side": "BUY",
      "sourceAmount": "$1.50",
      "mirroredAmount": "$1.00",
      "price": "$0.95",
      "orderId": "0xb20388a6e6862e3d298790ba1285f3f9410f362e12459035d8d84efc32b21650",
      "polygonscan": "https://polygonscan.com/tx/0x4eb79ebd6a0ec7556604d86001ba714e586134dcbf38b135e6740449160f87c0"
    },
    {
      "time": "2026-03-05 23:17:50",
      "market": "Will Balendra “Balen” Shah be the next Prime Minister of Nepal?",
      "outcome": "Yes",
      "side": "BUY",
      "sourceAmount": "$1.50",
      "mirroredAmount": "$1.00",
      "price": "$0.95",
      "orderId": "0x4570d440408ac78d0dd3668d965e16a89683012afd79639af78fee2676fccace",
      "polygonscan": "https://polygonscan.com/tx/0x6cbce99ac16b06cb2c673e6a5513534f652854595dd1ea6917f27ec019209238"
    }
  ]
}
```

## WIP Features (Not available for testing)

The following are implemented but not edge-case tested:

- **Multi-trader support** — multiple addresses can be watched simultaneously. Not tested for race conditions or high-volume scenarios.
- **Sell mirroring** — code exists but gated off by default (`mirrorSells: false`). Not exposed via CLI.
