"use client";
import { useState } from "react";
import { api, ApiError, type PhoenixStatus } from "@/lib/api";
import { useApi, fmtUsd } from "@/lib/use-api";
import { Card, Btn, Pill } from "./AppShell";

const field = "h-10 w-full rounded-[10px] border border-line-2 bg-card px-3 text-[14px] text-ink outline-none placeholder:text-faint focus:border-ink/40";

/**
 * The wallet's Phoenix account: perps trade from it. Registering takes one transaction from the
 * trading wallet, and USDC moves in from the same wallet. Both are signed by Jinx's limited key,
 * which Phoenix only lets move money between the wallet and its own Phoenix account.
 */
export function PhoenixAccount({ walletUsdc, onChange }: { walletUsdc: number | null; onChange?: () => Promise<unknown> | void }) {
  const status = useApi(() => api.phoenixStatus(), [], { pollMs: 20_000 });
  const [amount, setAmount] = useState("");
  const [out, setOut] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const s: PhoenixStatus | null = status.data;

  if (status.error && !s) {
    if ((status.error as ApiError).status === 501) return null;
    return <Card className="p-5 text-[13.5px] text-muted">Couldn’t read your Phoenix account: {status.error.message}</Card>;
  }
  if (!s) return <div className="h-40 animate-pulse rounded-[12px] bg-paper-2" />;
  if (!s.wallet) return null;
  const a = s.account;
  const n = Number(amount);
  const o = Number(out);
  const free = Math.floor((a?.withdrawableUsd ?? 0) * 100) / 100;

  const run = async (label: string, fn: () => Promise<string | null>) => {
    setBusy(label);
    setError(null);
    setDone(null);
    try {
      setDone(await fn());
      await status.refresh();
      await onChange?.();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <Card className="p-5">
      <div className="flex items-center justify-between gap-3">
        <div className="text-[15px] font-semibold tracking-[-0.015em] text-ink">Phoenix perps account</div>
        {a?.registered && a.canTrade ? <Pill tone="long">Ready</Pill> : !s.enabled ? <Pill tone="trigger">Practice for now</Pill> : null}
      </div>
      <p className="mt-1.5 text-[13px] leading-relaxed text-muted">
        Perps trade from your wallet’s account on Phoenix. Prediction markets trade from the wallet itself, so they need nothing here.
      </p>
      {!a ? (
        <p className="mt-3 text-[13px] text-trigger">{s.blockers.at(-1) ?? "Couldn’t read your Phoenix account."}</p>
      ) : !a.registered ? (
        <>
          <p className="mt-3 text-[13.5px] leading-relaxed text-ink-2">Connect your wallet to Phoenix once. It costs a tiny network fee in SOL.</p>
          <Btn className="mt-3" onClick={() => void run("register", async () => ((await api.phoenixRegister()).already ? "Already connected." : "Connected to Phoenix."))} disabled={busy != null}>
            {busy === "register" ? "Setting up…" : "Connect to Phoenix"}
          </Btn>
        </>
      ) : (
        <>
          <dl className="mt-3 grid grid-cols-2 gap-y-1.5 text-[13.5px]">
            <dt className="text-muted">Free to trade</dt>
            <dd className="tnum text-right text-ink">{fmtUsd(a.crossCollateralUsd, 2)}</dd>
            <dt className="text-muted">Account value</dt>
            <dd className="tnum text-right text-ink-2">{fmtUsd(a.portfolioUsd, 2)}</dd>
          </dl>
          <div className="mt-4 text-[13px] font-medium text-ink">Move USDC in from your wallet</div>
          <div className="mt-2 flex gap-2">
            <input className={field} inputMode="decimal" placeholder="Amount (USDC)" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ""))} />
            {walletUsdc != null && walletUsdc > 0 && (
              <button type="button" onClick={() => setAmount(String(Math.floor(walletUsdc * 100) / 100))} className="shrink-0 rounded-[10px] px-3 text-[13px] text-muted hover:text-ink">
                Max
              </button>
            )}
          </div>
          {walletUsdc != null && <div className="mt-1.5 text-[12.5px] text-muted">In your wallet: {walletUsdc.toFixed(2)} USDC</div>}
          <Btn
            className="mt-3 w-full"
            onClick={() => void run("deposit", async () => (await api.phoenixDeposit(n), (setAmount(""), `Moved ${fmtUsd(n, 2)} into Phoenix.`)))}
            disabled={busy != null || !(n > 0) || (walletUsdc != null && n > walletUsdc + 1e-9)}
          >
            {busy === "deposit" ? "Moving…" : n > 0 ? `Move ${fmtUsd(n, 2)}` : "Move USDC"}
          </Btn>
          {free > 0 && (
            <>
              <div className="mt-5 text-[13px] font-medium text-ink">Move USDC back to your wallet</div>
              <div className="mt-2 flex gap-2">
                <input className={field} inputMode="decimal" placeholder="Amount (USDC)" value={out} onChange={(e) => setOut(e.target.value.replace(/[^\d.]/g, ""))} />
                <button type="button" onClick={() => setOut(String(free))} className="shrink-0 rounded-[10px] px-3 text-[13px] text-muted hover:text-ink">
                  Max
                </button>
              </div>
              <div className="mt-1.5 text-[12.5px] text-muted">Free to move: {free.toFixed(2)} USDC. Money in open positions frees up when they close.</div>
              <Btn
                variant="ghost"
                className="mt-3 w-full"
                onClick={() => void run("withdraw", async () => (await api.phoenixWithdraw(o), (setOut(""), `Moved ${fmtUsd(o, 2)} back to your wallet.`)))}
                disabled={busy != null || !(o > 0) || o > free}
              >
                {busy === "withdraw" ? "Moving…" : o > 0 ? `Move ${fmtUsd(o, 2)} back` : "Move back"}
              </Btn>
            </>
          )}
        </>
      )}
      {done && <p className="mt-3 rounded-[10px] bg-[var(--long-soft)] px-3.5 py-2.5 text-[13px] text-ink">{done}</p>}
      {error && <p className="mt-3 text-[12.5px] text-short">{error}</p>}
    </Card>
  );
}
