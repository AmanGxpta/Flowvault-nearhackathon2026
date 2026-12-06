# Uniswap Developer Feedback: FlowVault Agents (ETHGlobal Agentic Markets)

We used the **Uniswap Trading API** as a second trading venue for FlowVault's agents: an agent's key (the same
secp256k1 key that owns its Hedera account) trades USDC → ETH on **Ethereum Sepolia**, and a **mainnet quote**
(1 ETH → USDC) cross-checks the ETH price our agents decide on. Code: `lib/flowvault/agents/uniswap.ts`.

Flow we built: `/check_approval` → one-time Permit2 approval sent by the agent → `/quote` (CLASSIC) → agent signs
`permitData` (EIP-712) → `/swap` → agent sends the Universal Router transaction → agent forwards the ETH to its owner.

## What worked well
- Testnet support (Sepolia, Unichain Sepolia, Base Sepolia) through the same endpoint and key made it possible to build
  an autonomous agent without risking real funds.
- `/check_approval` returning a ready-to-send approval transaction removed a lot of Permit2 boilerplate.
- `permitData` arrives as complete EIP-712 typed data, so signing it with viem's `signTypedData` was one call.
- A mainnet `/quote` is a convenient, keyed price oracle: our agents compare it with Coinbase candles and hold when the
  two disagree by more than 3%.

## Friction we hit
- `api-docs.uniswap.org` did not resolve for us; the docs live on `developers.uniswap.org`, and some doc URLs answered
  with a 303 to an `/llms.mdx/...` path. One canonical docs host would help agents and humans alike.
- Sending `x-permit2-disabled: true` on `/quote` returned a body with no `routing`, no `quote` and no error message, so
  it was hard to tell whether the header is unsupported, unsupported on testnets, or the request was wrong. An explicit
  error would help.
- `quote.priceImpact` units weren't obvious from the response alone (we treat it as a percentage). A unit in the field
  name or the schema would remove guesswork for agents that gate trades on price impact.
- Where the minimum output lives (`aggregatedOutputs[].minAmount` vs `output.amount`) took reading several responses.
  A top-level `minAmountOut` would make slippage checks simpler.
- We didn't find a documented way to send a CLASSIC swap's output to a different recipient, so our agent forwards the
  ETH to its owner in an extra transaction. A `recipient` field on `/swap` (if it exists, a clearer doc) would save a
  transaction per trade for agent and vault use cases.
- Testnet pool prices are naturally far from market (0.001 ETH quoted at ~47 test USDC on Sepolia). A note in the docs
  about which testnet tokens/pools are maintained would help builders pick a sane pair quickly.
- UniswapX (`/order`) is listed for mainnets only; a testnet path would let agent builders test gasless flows.

## Ideas for agent builders
- An "agent mode" quote option that returns price impact, minimum out and the exact router call in one compact object.
- Webhooks or a status endpoint for swap transactions, so an agent can record the fill without polling a node.
