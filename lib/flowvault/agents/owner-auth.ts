// Owner sign-in for the agent fleet: the owner proves their Hedera account by signing a one-time message in their
// wallet (HashPack, hedera_signMessage). We check the signature against the account's CURRENT public key from the
// mirror node. Wallets sign the prefixed form "\x19Hedera Signed Message:\n<len><message>"; the raw form is also
// accepted for wallets that sign the bytes as given.
import "./protobuf-fix.ts";
import { PublicKey } from "@hiero-ledger/sdk";
import { proto } from "@hiero-ledger/proto";
import { mirror } from "./mirror.ts";
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3";
import { bytesToHex } from "@noble/hashes/utils";

export const prefixed = (message: string) => "\x19Hedera Signed Message:\n" + new TextEncoder().encode(message).length + message;

export function challengeText(account: string, nonce: string, at: number) {
  return `FlowVault: sign in as ${account} to manage your agent fleet.\nThis costs nothing and moves nothing.\nNonce: ${nonce}\nIssued: ${new Date(at).toISOString()}`;
}

const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const fromHex = (s: string) => Uint8Array.from(s.replace(/^0x/, "").match(/../g) ?? [], (h) => parseInt(h, 16));

/** Signatures out of a wallet's answer: a base64 SignatureMap (WalletConnect), or a bare hex/base64 signature. */
export function signaturesFrom(answer: string): Uint8Array[] {
  const out: Uint8Array[] = [];
  const s = answer.trim();
  if (/^(0x)?[0-9a-f]+$/i.test(s) && s.replace(/^0x/, "").length % 2 === 0) out.push(fromHex(s));
  try {
    const bytes = fromB64(s);
    try {
      const map = proto.SignatureMap.decode(bytes);
      for (const p of map.sigPair ?? []) {
        const sig = p.ed25519 ?? p.ECDSASecp256k1 ?? null;
        if (sig?.length) out.push(sig);
      }
    } catch { /* not a SignatureMap */ }
    if (bytes.length === 64) out.push(bytes);
  } catch { /* not base64 */ }
  return out;
}

export function verifyWith(publicKey: PublicKey, message: string, answer: string) {
  const forms = [new TextEncoder().encode(prefixed(message)), new TextEncoder().encode(message)];
  for (const sig of signaturesFrom(answer)) for (const m of forms) {
    try { if (publicKey.verify(m, sig)) return true; } catch { /* wrong length for this key type */ }
  }
  return false;
}

export async function verifyOwner(account: string, message: string, answer: string) {
  const a = await mirror(`/api/v1/accounts/${account}`);
  const k = a.key;
  if (!k || (k._type !== "ED25519" && k._type !== "ECDSA_SECP256K1")) throw new Error("This account has a key FlowVault can't check (threshold or key list). Use a single-key account.");
  const pk = k._type === "ED25519" ? PublicKey.fromStringED25519(k.key) : PublicKey.fromStringECDSA(k.key);
  return verifyWith(pk, message, answer);
}

/** EVM wallets (MetaMask on Hedera): personal_sign over the message; returns the recovered 0x address (lowercase). */
export function recoverEvm(message: string, signatureHex: string): string {
  const sig = fromHex(signatureHex);
  if (sig.length !== 65) throw new Error("Unexpected signature length.");
  const msg = new TextEncoder().encode(message);
  const digest = keccak_256(new Uint8Array([...new TextEncoder().encode("\x19Ethereum Signed Message:\n" + msg.length), ...msg]));
  let v = sig[64];
  if (v >= 27) v -= 27;
  if (v !== 0 && v !== 1) throw new Error("Invalid signature recovery id.");
  const pub = secp256k1.Signature.fromCompact(sig.slice(0, 64)).addRecoveryBit(v).recoverPublicKey(digest).toRawBytes(false);
  return "0x" + bytesToHex(keccak_256(pub.slice(1)).slice(-20));
}

/** The Hedera account behind an EVM address (its ECDSA alias), or null if none exists yet. */
export async function accountForEvm(address: string): Promise<{ id: string; keyType: string | null } | null> {
  try {
    const a = await mirror(`/api/v1/accounts/${address.toLowerCase()}`);
    return a?.account ? { id: a.account, keyType: a.key?._type ?? null } : null;
  } catch {
    return null;
  }
}
