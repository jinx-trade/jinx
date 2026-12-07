"use client";
import { useEffect, useRef } from "react";
import { useSigners, useWallets } from "@privy-io/react-auth";
import { useCreateWallet as useCreateSolanaWallet } from "@privy-io/react-auth/solana";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useApi } from "@/lib/use-api";

/**
 * Signing in is the consent: once someone has a Jinx account, their Solana trading wallet is made
 * ready by itself, on whatever page they're on. Nothing to click and no Wallets page to visit: the
 * wallet is created and Jinx's limited signer is added (it can only sign Phoenix and Jupiter
 * prediction-market transactions). Each step runs at most once per value per session; the Wallets
 * page keeps buttons for anything that failed.
 */
export function WalletAutopilot() {
  const auth = useAuth();
  const on = auth.enabled && auth.authenticated;
  const { ready } = useWallets();
  const { createWallet: createSolanaWallet } = useCreateSolanaWallet();
  const { addSigners } = useSigners();
  const sol = useApi(on ? () => api.solanaStatus() : null, [on], { pollMs: 30_000 });
  const done = useRef(new Set<string>());
  const busy = useRef(false);

  const step = (key: string, fn: () => Promise<unknown>, refresh: () => Promise<unknown>) => {
    if (busy.current || done.current.has(key)) return;
    done.current.add(key);
    busy.current = true;
    void fn()
      .then(refresh)
      .catch((e) => console.warn(`[wallets] ${key.split(":")[0]} didn't finish:`, (e as Error).message))
      .finally(() => {
        busy.current = false;
      });
  };

  const solEmbedded = auth.wallets.find((w) => w.chain === "solana" && w.embedded);
  const t = sol.data;
  useEffect(() => {
    if (!on || !ready || !t) return;
    const address = t.wallet?.address ?? solEmbedded?.address ?? null;
    if (!address) return step("create-solana", () => createSolanaWallet(), sol.refresh);
    if (t.wallet?.delegated || !t.signerId || !t.policyId) return;
    step(`signer:${address}`, async () => {
      await addSigners({ address, signers: [{ signerId: t.signerId!, policyIds: [t.policyId!] }] });
      await api.linkSolana(address);
    }, sol.refresh);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [on, ready, t, solEmbedded?.address]);

  return null;
}
