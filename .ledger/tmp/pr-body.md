## What

Adds **Nano (XNO)** as a third settlement rail alongside EVM (USDC) and Solana, so the starter kit's paid API can be paid in the only production rail where a payment is **final in ~1 second with zero fees** and no onboarding for the buyer beyond a Nano wallet.

## Why

Every x402 seller that supports EVM or Solana today faces the same two frictions: the buyer needs a gas token (ETH/SOL) and a token account, and the facilitator absorbs a cut. Nano (XNO) eliminates all three — no gas, no smart contracts, no token accounts, and no facilitator, because a Nano payment *is* a confirmed block. This is the cheapest possible answer to the starter kit's own motivating question in the README: *"An AI agent can't fill in a credit-card form."*

## How it works

Nano is settled by the merchant confirming the exact-amount block reached their address on the Nano network — verification **is** settlement. There is no second on-chain step and nothing for the merchant to run.

- **`src/NanoProvider.ts`** (new): builds `nano:mainnet` x402 requirements (amount in raw XNO with the standard 30 decimals, `asset: XNO`, receive-only `nano_` payTo) and confirms exact-amount blocks via a Nano RPC (`rpc.nano.to`). The RPC fetch is injectable so the logic is unit-testable offline.
- **`src/MerchantExecutor.ts`**: routes `nano:`/`nano` networks to `NanoProvider` for requirements, verification and settlement — no ERC-20 path, no token-account path, no facilitator call.
- **`src/server.ts`** and **`.env.example`**: accept `NETWORK=nano` (or `nano:nano-test-network`) and a `nano_` `PAY_TO_ADDRESS`. The server only needs the public `nano_` address — no private key.
- **`src/testClientNano.ts`** + **`npm run test:nano`**: 24 offline unit tests (amount math, requirement shape, offline RPC fallback), no testnet or key required.

## How to verify

```bash
npm install
npm run test:nano        # 24 passed, 0 failed, fully offline
npm run build

# Run the server paid in Nano (receive-only address, no private key):
PAY_TO_ADDRESS=nano_YourNanoAddress NETWORK=nano node dist/server.js
# GET /health -> payment.network "nano"; POST /process -> accepts[0].network "nano:mainnet", asset "XNO"
```

A merchant needs only its public `nano_` receive address to accept payments — the same receive-only design the starter kit already uses for EVM.

## Design note

I followed the existing receive-only architecture (server keeps no private key). Nano makes this even more complete than the EVM path, which still needs either a facilitator or a merchant key for direct settlement. No dependencies were added beyond what ships with the repo (`fetch` is a Node global).

No changes to existing EVM/Solana behavior.
