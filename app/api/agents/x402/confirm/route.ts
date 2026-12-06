// A paid data endpoint (x402, Hedera testnet): one price confirmation from three sources for 0.01 HBAR.
// Without a payment it answers 402 with the requirements; with one, the facilitator verifies and settles it.
import { confirmHandler } from "@/lib/flowvault/agents/x402-confirm";

export const GET = (r: Request) => confirmHandler(r);
