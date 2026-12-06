# Decisions log: FlowVault at ETHGlobal Agentic Markets

Each entry: what we chose, what we turned down, and why. Newest last. Dates are IST.

## D1. Keep building on the existing FlowVault codebase (2026-12-03)
- **Chose:** continue the FlowVault repo on a new branch, `ethglobal-agentic-markets`.
- **Turned down:** a new project reusing ideas from FlowVault.
- **Why:** Uniswap's prize is continuity-only, so a new repo couldn't enter it. ETHGlobal's "From Scratch" category forbids copied code. The base product (portfolio, cards, markets, multi-swap, snapshot) is what makes the entry finalist-grade and can't be rebuilt in 72 hours.

## D2. The entry: a fleet of named agents that compete for your money (2026-12-03)
- **Chose:** agents under your ENS name that trade on Hedera, log every decision to HCS first, and are scored against plain DCA by an Arena that prunes and spawns.
- **Turned down:** a business-account positioning (rejected by the owner), "pay anyone by a date" (a NEAR winner already does it), and agent spending vaults (more than ten NEAR winners).
- **Why:** it answers the Hedera brief (smart DeFi agent with guardrails, HCS audit trail, competing agents, on-chain identity) and the ENS brief (fleet subtree, spawn/prune, EAC, ENSIPs) with one product, and fits the event's theme.

## D3. Mark the starting point with a tag (2026-12-04)
- **Chose:** tag `pre-agentic-markets` on `3673c32`, the last commit before hacking began.
- **Why:** judges can diff exactly what was built at the event.

## D4. Narrow the repo's "agent never signs" rule instead of removing it (2026-12-04)
- **Chose:** an agent may sign with its OWN Hedera account, only within the allowance the owner granted, on testnet, and only after its decision is on HCS. Owner keys are never held.
- **Why:** Hedera's track requires an agent that executes; the rule's intent (FlowVault never controls the owner's money) still holds.

## D5. Guardrail = one Hedera account per agent + a HIP-336 allowance (2026-12-04)
- **Chose:** the owner approves a capped allowance to each agent's own account. The agent pulls one trade's amount with an approved transfer, swaps, and the router pays the output straight to the owner.
- **Turned down:** a custom vault contract (audit surface, time), and the router spending the owner's allowance directly (SaucerSwap's router takes tokens from `msg.sender`, so it can't).
- **Why:** the network itself refuses a pull above the allowance (`AMOUNT_EXCEEDS_ALLOWANCE`), so the hard limit holds even if FlowVault's server were compromised. Proven on testnet.

## D6. Decision record on HCS before the trade (2026-12-04)
- **Chose:** a compact JSON record (inputs and their sources, signals, proposal, rule result, options turned down) submitted to the fleet's topic before the pull, then an outcome record naming the decision's sha256. The topic has a submit key, so FlowVault's operator is its only writer.
- **Why:** consensus timestamps prove the decision came first; the hash links outcome to decision; Verify recomputes both from public data.

## D7. Signals from the real market, fills on testnet pools (2026-12-04)
- **Chose:** decisions use mainnet HBAR/USD (Coinbase 30-minute candles, cross-checked against SaucerSwap's mainnet price; Kraken as a fallback since D17). Trades fill on SaucerSwap testnet pools.
- **Why:** testnet pool prices are arbitrary; real prices make the strategies meaningful. Agents hold when data is stale, short, or the two sources disagree by more than 3%.

## D8. Score from HCS only, against a plain DCA (2026-12-04)
- **Chose:** average cost per unit vs a plain DCA that buys the base amount every cycle the agent ran, at the same reference prices. "Not enough data" below 8 cycles or 4 fills. Prune the worst when it trails plain DCA or the leader by ≥ 50 bps; spawn a deterministic variant of the leader with the same limits.
- **Why:** Hedera judges "smart, not profitable"; beating a naive benchmark is a fair test, and anyone can recompute it.

## D9. SaucerSwap V1 router (2026-12-04)
- **Chose:** V1 (`0.0.19264`) for agent swaps.
- **Turned down:** V2 concentrated liquidity.
- **Why:** V1's USDC/HBAR testnet pool is deep (322k USDC / 128k HBAR) and the free mirror-node `getAmountsOut` quote is simple.

## D10. Force protobufjs off the Worker's Buffer (2026-12-04)
- **Chose:** `protobuf-fix.ts` sets `util.Buffer = null` before the Hedera SDK loads.
- **Why:** the Worker's Node-compat `Buffer.utf8Write` differs from Node's, which corrupted every encoded transaction ("length is out of range"). The plain Uint8Array writer works everywhere.

## D11. Owner wallet = MetaMask on Hedera EVM (2026-12-04)
- **Chose:** MetaMask on Hedera testnet (chain 296). Sign-in with `personal_sign` (FlowVault creates the testnet account on first use), allowances with the token's ERC-20 `approve`, large moves approved by sending exactly the amount.
- **Turned down:** HashPack via WalletConnect (`@hashgraph/hedera-wallet-connect` pulls ethers, Reown AppKit and a pinned older SDK, and needs a project id).
- **Why:** lighter, and the same address owns `flowvault.eth` on Sepolia. MetaMask can't sign a native scheduled transaction, so schedules stay in the code (and the smoke test) for Hedera-native wallets.

## D12. ERC-8004 identity on Hedera's existing registry (2026-12-04)
- **Chose:** each agent registers itself in the ERC-8004 Identity Registry already deployed on Hedera testnet (`0x8004A818…`, "AgentIdentity" v2.0.0), signing with its own key; the registration file is a `data:` URI.
- **Why:** it's one of Hedera's bonus items, and it gives ENS's ENSIP-25 record something real to point to. A `data:` URI can't go stale or disappear.

## D13. ENS: a resolver per agent, a registry per fleet (2026-12-04)
- **Chose:** `flowvault.eth` gets a FlowVault UserRegistry (the owner keeps every role; the operator only registers, unregisters and renews). Each fleet `<fleet>.flowvault.eth` has its own registry (the subtree). Each agent name has its own PermissionedResolver, where EAC grants the agent's key only text and data roles.
- **Turned down:** one shared resolver (EAC can't scope roles to a single name on a resolver) and wildcard records only (no real per-agent names to register and prune).
- **Why:** per-agent EAC delegation is exactly what ENS asked for; spawn and prune become real registry operations.

## D14. Uniswap as a second venue for the same agents (2026-12-04)
- **Chose:** a Uniswap venue on Sepolia through the Trading API (Permit2 approval, signed quote, `/swap`), signed by the same agent key, decisions still on HCS. Uniswap's mainnet quote also cross-checks the ETH price.
- **Turned down:** a separate Uniswap route in the Swap screen only.
- **Why:** it keeps one story ("Hedera is the agents' public record, wherever they trade") and is a real API integration in a continuity project. A pull above the ERC-20 allowance is sent anyway, so the refusal is an on-chain revert.

## D15. Deploy as a separate Worker (2026-12-05)
- **Chose:** Worker `flowvault-agentic` with a new D1 database, at https://flowvault-agentic.amangpt314.workers.dev.
- **Turned down:** redeploying `flowvault-app`.
- **Why:** `flowvault-app` is the live NEAR hackathon submission and must stay as judged.

## D16. The branch is the submission (2026-12-05)
- **Chose:** submit branch `ethglobal-agentic-markets` of the existing FlowVault repo.
- **Turned down:** a new, neutrally named repo.
- **Why:** the owner's call; continuity is clearer with the full history in one repo.

## D17. A demo fleet on the production cron, and data fallbacks (2026-12-05)
- **Chose:** a demo fleet owned by a test key (not anyone's wallet) runs on the deployment so the Arena has a real track record by demo time. Coinbase candles get a retry and a Kraken fallback; ERC-8004 registration waits for the new account to be visible to the relay and retries on later cycles.
- **Why:** the first production cycle saw no Coinbase candles (the agent correctly held), and the first registrations failed because the relay didn't know the brand-new accounts yet.

## D18. Commit per milestone, no co-author trailer (2026-12-04)
- **Chose:** one commit per working milestone in the repo's `[area]: what changed` style, no Claude co-author trailer.
- **Why:** the owner's preference; judges read the history to see what was built when.

## D19. ERC-8004 points at a live card URL (2026-12-05)
- **Chose:** the registry stores a short URL (`/api/agents/card?id=…`) that serves the registration file live; the relay estimates gas.
- **Turned down:** the whole registration file as an on-chain `data:` URI (D12).
- **Why:** on the deployment the longer file ran out of gas (591k of 600k) and Hedera charged ~1.16 HBAR per reverted attempt. A URL is cheap, and the card can show the agent's current ENS name and state without another transaction.

## D20. FlowVault pays agents' testnet fees (2026-12-05)
- **Chose:** the operator tops an agent's HBAR up to 10 when it drops below 4; the SaucerSwap router is approved once per agent; the swap gas limit is 1,000,000 (a swap uses ~873k).
- **Why:** a SaucerSwap swap through the HTS precompile costs ~1.5 HBAR, so a 30-minute agent spends ~75 HBAR a day. The owner's money is never used for fees.

## D21. Fix owner pain found in the first real run (2026-12-06)
- **What happened:** the owner's two allowance approvals reverted with Hedera code 184 (`TOKEN_NOT_ASSOCIATED_TO_ACCOUNT`, ~1.24 HBAR each): a brand-new account isn't linked to USDC until it receives some. Separately, MetaMask requests went to another extension (Noir Wallet) that owned `window.ethereum`.
- **Chose:** "Set allowance" fetches test USDC first when the account isn't linked (auto-association links it on receipt); the owner wallet finds MetaMask by its EIP-6963 id and asks for account permission after switching chains.
- **Also:** the Uniswap pull's gas limit went from 120k to 250k after Circle's Sepolia USDC used 118.5k and reverted; the next cycle filled through the Trading API.

## D22. x402: agents buy a price confirmation from FlowVault's own paid endpoint (2026-12-06)
- **Chose:** a paid endpoint (`/api/agents/x402/confirm`, 0.01 HBAR, Hedera `exact` scheme, x402.org facilitator) that returns a Coinbase/Kraken/SaucerSwap median; each agent pays from its own account before deciding, holds if it disagrees with its candles by more than 3%, and records the payment in the decision.
- **Turned down:** a third-party paid API (none found for this data on Hedera testnet in the time left).
- **Why:** it's the remaining Hedera extra-points item and adds a real guard. The Worker calls the handler in-process because a Worker can't fetch its own workers.dev URL; the x402 exchange and settlement are unchanged.

## D23. MCP for agents, records kept by the agents (2026-12-06)
- **Chose:** a read-only MCP server (`verify_fleet`, `get_agent`, `get_decisions`) published as ENSIP-26 `agent-endpoint[mcp]`; after its cycles a named agent writes `flowvault.status` and `flowvault.last-decision` with its own key.
- **Why:** ENS asked how to reach each agent over MCP/A2A; agents updating their own records is EAC delegation in daily use.

## D24. Cadence per agent, cron every 5 minutes; NEAR labels hidden (2026-12-06)
- **Chose:** the cron runs every 5 minutes and only runs agents that are due; each agent's cadence (5 min–4 h) is set on its card. The owner's fleet runs every 5 minutes so the Arena (8 cycles minimum) can score it before judging. The shell's footer and workspace badge no longer mention NEAR.
- **Turned down:** ENS on mainnet. It would need real ETH, and per ENS's deployment docs mainnet registrations still run on ENSv1 until the v2 launch completes; Sepolia is the documented ENSv2 network.
