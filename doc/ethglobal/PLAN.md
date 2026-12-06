# FlowVault at ETHGlobal Agentic Markets: plan and progress

Living document. Updated as each milestone lands; the matching commits are on branch `ethglobal-agentic-markets`.
Everything after tag `pre-agentic-markets` (commit `3673c32`, 2026-11-15) was built at the event.

## The entry in one line

**Agents that have to earn your money.** A fleet of named AI agents trades your portfolio on Hedera. Each agent has its
own Hedera account and can only pull what your on-chain allowance lets it. Every decision is written to Hedera
Consensus Service (HCS) before anything moves. An Arena scores each agent against a plain DCA, prunes the laggard and
spawns a variant of the leader. Every agent is an ENS name under your fleet's name, linked to its ERC-8004 identity
on Hedera. The same agent key can also trade on Uniswap.

The base FlowVault product (portfolio across wallets, opportunity cards, multi-swap, markets, share snapshot) stays as
it was; the agents are the new layer on top.

## Event facts

| | |
|---|---|
| Event | ETHGlobal Agentic Markets (async), https://ethglobal.com/events/agenticmarkets |
| Hacking | Thu Dec 3, 22:30 IST → **submit by Sun Dec 6, 22:30 IST** (aim: 20:00) |
| Category | Extend Open Source (existing code welcome; README separates before and after) |
| Sponsor SDK limit | 3: Hedera, ENS, Uniswap (Tachi left out) |
| Live deployment | https://flowvault-agentic.amangpt314.workers.dev (Cloudflare Worker `flowvault-agentic`, D1 `flowvault-agentic`, cron every 30 min) |
| Submission branch | `ethglobal-agentic-markets` on the existing FlowVault repo |

## Prize tracks and how we meet them

### Hedera: Smartest DeFi Agent ($7,000)

| Requirement / extra | Status | Where |
|---|---|---|
| Agent decides and executes a DeFi action on Hedera | Done (live testnet swaps on SaucerSwap) | `lib/flowvault/agents/runner.ts`, `hedera.ts` |
| README: setup, architecture, how the agent decides | To do | `README.md` |
| Demo video ≤ 5 min showing a decision and the action | To do (Sunday) | |
| Reacts to live data | Done: Coinbase 30-min candles, SaucerSwap mainnet cross-check, Kraken fallback | `market.ts` |
| Guardrails: spending limits, human approval for large moves | Done: per-agent HIP-336 allowance (network refuses above it), policy caps, approvals | `core.ts` `checkPolicy`, `hedera.ts` |
| Decision audit trail on HCS | Done: decision before trade, outcome after, canonical hash | `core.ts`, `verify.ts` |
| Multiple agents coordinating or competing | Done: Arena, prune and spawn | `arena.ts` |
| Pays for its own data via x402 | Done: agents buy a three-source confirmation (0.01 HBAR, x402.org facilitator) before deciding | `x402.ts` |
| On-chain agent identity (ERC-8004 / HCS-14) | Done: each agent registers itself in ERC-8004 on Hedera testnet | `identity.ts` |

### ENS: Best Integration of AI Agents with ENSv2 ($5,000)

| Requirement / extra | Status | Where |
|---|---|---|
| Names registered and resolving on Sepolia | Built and dry-run checked; needs the owner's one-time setup | `ens.ts` |
| Fleet as a subtree, spawn and prune | Built: `<fleet>.flowvault.eth` registry, Arena registers and unregisters | `ens.ts`, `runner.ts` |
| Enhanced Access Control delegating record edits | Built: one resolver per agent, only the agent's key may set its text/data | `ens.ts` |
| ENSIP-26 context and endpoints | Done: web and MCP (`/api/agents/mcp`) | `ens.ts`, `mcp/route.ts` |
| ENSIP-25 link to an agent registry | Built: ERC-8004 entry on Hedera | `ens.ts` |
| ENSIP-28 accounts with signed consent | Built: Hedera EVM account, EIP-712 consent signed by the agent | `ens.ts` |
| ENSIP-31 payment preference | Built: USDC on Hedera | `ens.ts` |
| No hard-coded values | Names, owners and records come from the fleet and agents | |
| Live demo link (video alone doesn't qualify) | Deployed | link above |

### Uniswap: Build with Uniswap, Continuity ($2,000)

| Requirement | Status | Where |
|---|---|---|
| Real Uniswap integration | Built: Trading API venue for agents on Sepolia (Permit2, quote, swap) and a mainnet price cross-check | `uniswap.ts` |
| Public repo | Existing FlowVault repo, branch `ethglobal-agentic-markets` | |
| `FEEDBACK.md` | To do | |
| Developer Feedback Form with a link to `FEEDBACK.md` | To do (owner submits) | https://developers.uniswap.org/hackathon-feedback |
| README points to exact code lines | To do | |

## Architecture

```
Browser (FlowVault UI + Agents and Verify screens)
   │  MetaMask on Hedera testnet (chain 296) and Sepolia
Cloudflare Worker flowvault-agentic (+ D1)
   ├── /api/agents          fleet, run, pause/resume, arena, approvals, faucet, ENS setup
   ├── /api/agents/auth     MetaMask sign-in (creates the owner's testnet account on first use)
   ├── /api/agents/verify   public re-check of any fleet's HCS topic
   └── cron (30 min)        due agents: read → decide → HCS → check → pull → swap → HCS
Hedera testnet
   ├── HCS topic per fleet  decisions before trades, outcomes after (operator is the only writer)
   ├── agent accounts       one ECDSA account per agent; owner's allowance granted to it
   ├── SaucerSwap V1        USDC → HBAR, output paid straight to the owner
   └── ERC-8004 registry    0x8004A818… (agents register themselves)
Sepolia
   ├── ENSv2                flowvault.eth → <fleet>.flowvault.eth → <agent>.<fleet>.flowvault.eth
   └── Uniswap              Trading API venue (USDC → ETH)
```

## Milestones

| # | Milestone | Status | Commit |
|---|---|---|---|
| 0 | Branch, `pre-agentic-markets` tag, risk tests (SDK in Worker, SaucerSwap liquidity, ENSv2 on Sepolia, Uniswap API) | Done | tag |
| 1 | Agent core: strategies, rules, HCS records, Arena (tests) | Done | `538cbcb` |
| 2 | Hedera adapter + live smoke (HCS, allowance pull, swap, refusal, schedule) | Done | `2698326` |
| 3 | Runner, storage, API, cron, public Verify | Done | `d8c05d6` |
| 4 | Hedera SDK encoding fix in the Worker + end-to-end through the app | Done | `1179e0a` |
| 5 | MetaMask owners: sign-in, faucet, ERC-20 allowance, transfer approvals | Done | `cc92981` |
| 6 | Agents and Verify screens | Done | `c196130` |
| 7 | ERC-8004 identity on Hedera | Done | `3fd45c9` |
| 8 | ENSv2 names, EAC per agent, ENSIP records | Built, awaiting owner setup | `bdf53ed` |
| 9 | Uniswap venue on Sepolia | Built, awaiting Sepolia USDC | `23d0b33` |
| 10 | Deploy `flowvault-agentic`, demo fleet on the production cron (topic 0.0.11746389) | Done | `f8afe1c` |
| 11 | Price fallback (Kraken); ERC-8004 by card URL (agents #346, #347); fee top-ups; router approved once | Done | `811bd0c` |
| 12 | Hide NEAR in this build (chain switch) | Cut (time); README explains NEAR code is from before the event | |
| 13 | README (before/after, how agents decide, sponsor code links, claims table, limits), `FEEDBACK.md` | Done | `ff8ff01` |
| 14 | Owner ran ENS setup (`defi-fleet.flowvault.eth`, `dca.defi-fleet.flowvault.eth`, ERC-8004 #610); Uniswap agent filled live on Sepolia; Arena pruned `momentum` (−303 bps) and spawned `dca-g1` | Done | |
| 15 | Video, submission form, Uniswap feedback form | To do (Sunday) | |

## Cut order if time runs short

1. x402 data purchases
2. MCP endpoint for `agent-endpoint[mcp]`
3. Uniswap agent live run (keep the code and the mainnet price cross-check)
4. Spawn automation (keep scoring; spawn by hand)

Never cut: a real agent trade on Hedera, the HCS log, the allowance limit and its on-chain refusal, the ENS names, the
live deployment, the video.

## Submission checklist

- [x] README: what existed before the tag and what was built at the event
- [x] README: how each agent decides (Hedera requirement)
- [x] README: per-sponsor section with links to exact lines
- [x] CLAIMS table: a HashScan, Etherscan or ENS link per claim
- [ ] `FEEDBACK.md` (done) and the Uniswap feedback form (owner)
- [x] ENS names resolving on Sepolia
- [ ] Live demo link works from a clean browser
- [ ] Video ≤ 5 minutes
- [x] Branch pushed with the tag (public repo AmanGxpta/Flowvault-nearhackathon2026)

## Final-hours additions (2026-12-06)
- MCP server and `agent-endpoint[mcp]`; agents keep their own ENS status records current (`23bdcde`)
- Progress dialog for spawning, Arena rounds and naming (`73981af`)
- x402: agents pay for their own data on Hedera
