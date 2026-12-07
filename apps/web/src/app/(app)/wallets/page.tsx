"use client";
import { Suspense } from "react";
import { SolanaSetup } from "@/components/app/SolanaSetup";
import { OwnRpc } from "@/components/app/OwnRpc";
import { IS_GUEST, useAuth } from "@/lib/auth";
import { PageHeader, Btn, Empty } from "@/components/app/AppShell";

/** One wallet: the user's own Solana trading wallet, for perps on Phoenix and prediction markets on Jupiter. */
function Live() {
  const auth = useAuth();
  return (
    <>
      <PageHeader title="Wallets" sub="Jinx trades from a wallet you own. It can place trades for you, but it can never withdraw." />
      <div className="px-5 py-6 lg:px-10">
        {!auth.enabled ? (
          <Empty title="Trading isn’t available here" sub={IS_GUEST ? "This demo runs without sign-in, so it has no wallets. Practice runs and tests work." : "This server runs without accounts."} />
        ) : !auth.authenticated ? (
          <Empty title="Sign in to set up trading" sub="A Solana wallet for perps on Phoenix and prediction markets on Jupiter." action={<Btn onClick={auth.login}>Sign in</Btn>} />
        ) : (
          <>
            <SolanaSetup />
            <OwnRpc />
          </>
        )}
        <p className="mt-6 text-[12.5px] text-faint">Not financial advice. Leverage can lose more than you expect, and an outcome share can end up worth nothing.</p>
      </div>
    </>
  );
}

export default function LivePage() {
  return (
    <Suspense>
      <Live />
    </Suspense>
  );
}
