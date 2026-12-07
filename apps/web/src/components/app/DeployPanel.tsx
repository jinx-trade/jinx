"use client";
import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { instrumentLabel, type Strategy } from "@jinx/strategy";
import { api, ApiError } from "@/lib/api";
import { useAuth, useRequireAuth } from "@/lib/auth";
import { useApi } from "@/lib/use-api";
import { useTradingVenues, type Venues } from "@/lib/trading";
import Link from "next/link";
import { Btn, Card } from "./AppShell";

/** Seconds between checks: 15 s when a stop, a target or a fast market needs watching, else 30 s. */
export function checkInterval(s: Strategy | undefined): number {
  if (!s) return 30;
  const fast = s.actions.some(
    (a) =>
      a.type === "copy" ||
      (a.type === "open" &&
        (a.instrument.kind === "token" || a.instrument.kind === "outcome" || Boolean(a.exits.stopLoss || a.exits.takeProfit || a.exits.trailingStopPct)))
  );
  return fast ? 15 : 30;
}

function Segmented<T extends string | number>({ value, options, onChange, label }: { value: T; options: readonly (readonly [T, string, boolean?])[]; onChange: (v: T) => void; label: string }) {
  return (
    <div role="radiogroup" aria-label={label} className="grid rounded-[10px] bg-paper-2 p-0.5" style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }}>
      {options.map(([v, l, disabled]) => (
        <button
          key={String(v)}
          role="radio"
          aria-checked={value === v}
          disabled={disabled}
          onClick={() => onChange(v)}
          className={`h-8 rounded-[8px] text-[13px] transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${value === v ? "bg-raised font-medium text-ink shadow-[0_1px_2px_rgba(0,0,0,.08)]" : "text-muted hover:text-ink"}`}
        >
          {l}
        </button>
      ))}
    </div>
  );
}

/**
 * What a strategy with stated amounts ("0.05 SOL", "$50") spends, so the run needs no budget field.
 * Null when any buy is a percentage of the account or can't be priced.
 */
export function statedSpend(s: Strategy | undefined, solUsd: number | null): { usd: number; text: string } | null {
  if (!s) return null;
  let usd = 0;
  const parts: string[] = [];
  for (const a of s.actions) {
    // Copy trading: room for every copy it may hold at once.
    if (a.type === "copy") {
      // A share of the supply costs at most that share of the largest market cap the filters allow.
      const capMcap = a.filters?.maxMarketCapUsd;
      const per = a.size.unit === "usd" ? a.size.value : a.size.unit === "native" && solUsd ? a.size.value * solUsd : a.size.unit === "supply_pct" && capMcap ? (capMcap * a.size.value) / 100 : null;
      if (per == null) return null;
      usd += per * a.maxOpen;
      parts.push(
        `${a.size.unit === "usd" ? `$${a.size.value.toLocaleString("en-US")}` : a.size.unit === "supply_pct" ? `up to $${Math.round(per).toLocaleString("en-US")} (${a.size.value}% of the supply)` : `${a.size.value} SOL`} a copy, up to ${a.maxOpen} at once`
      );
      continue;
    }
    if (a.type !== "open") continue;
    const size = a.size;
    if (size.unit === "usd") {
      usd += size.value;
      parts.push(`$${size.value.toLocaleString("en-US")}`);
    } else if (size.unit === "native" && a.instrument.kind === "token") {
      const quote = a.instrument.quote;
      if (quote === "USDC") usd += size.value;
      else if (solUsd) usd += size.value * solUsd;
      else return null;
      parts.push(`${size.value} ${quote}`);
    } else return null;
  }
  return usd > 0 ? { usd, text: parts.join(" + ") } : null;
}

/** Why a strategy can't trade with real money yet (null when it can). */
const SIGNAL_NAMES: Record<string, string> = { social: "social sentiment", news: "news", post_match: "match results", model: "model forecasts" };

export function liveBlocker(s: Strategy | undefined, venues: Venues | null = null): string | null {
  if (!s) return null;
  const fake = [...new Set(s.signals.filter((x) => venues?.simulated?.includes(x.kind)).map((x) => SIGNAL_NAMES[x.kind] ?? x.kind))];
  if (fake.length) return `This strategy uses ${fake.join(" and ")}, which Jinx doesn’t have live data for yet, so it can’t trade real money.`;
  // Seeded examples point at sample markets until a real one is found (sample ids are lowercase words).
  const doc = JSON.stringify(s);
  if (doc.includes("ExampLeMint") || /"venue":"(hyperliquid|jupiter)","market":"[a-z][a-z0-9-]*"/.test(doc))
    return "This example still points at a sample market. Make a copy and pick a real market first.";
  // Older strategies that follow someone else's trades.
  if (s.actions.some((a) => a.type === "copy")) return "Jinx trades perps on Phoenix and prediction markets on Jupiter only. Run this one as alerts.";
  for (const a of s.actions) {
    if (a.type !== "open") continue;
    if (a.instrument.kind === "synth") return "Jinx trades perps on Phoenix and prediction markets on Jupiter only. Run this one as alerts.";
    if (a.order.type === "limit") return "Limit orders can’t be traded live yet. Use a market order with a slippage limit.";
    const k = a.instrument.kind;
    if (k === "token" || k === "spot") return "Jinx trades perps on Phoenix and prediction markets on Jupiter only. Run this one as alerts.";
    if (k === "perp" && a.instrument.venue === "hyperliquid") return "Jinx trades perps on Phoenix. Pick the Phoenix market for this coin.";
    if (k === "outcome" && a.instrument.venue === "polymarket") return "Polymarket markets are watch-only. Use their odds to trade a Jupiter market or a perp instead.";
    if (k === "outcome" && a.instrument.venue !== "jupiter") return "Jinx trades prediction markets on Jupiter. Pick a Jupiter market.";
  }
  return null;
}

/** "Long BTC 5×" when the strategy is a single order that fires right away; null for anything conditional. */
function orderNow(s: Strategy | undefined): string | null {
  if (!s) return null;
  const opens = s.actions.filter((a) => a.type === "open");
  if (opens.length !== 1) return null;
  const open = opens[0] as { on: string[]; side?: string; leverage?: number; instrument: Parameters<typeof instrumentLabel>[0] };
  const immediate = open.on.every((id) => {
    const w = s.triggers.find((t) => t.id === id)?.when as { op?: string; right?: { value?: unknown } } | undefined;
    return w?.op === "gt" && w.right?.value === 0;
  });
  if (!immediate) return null;
  const perpLike = open.instrument.kind === "perp" || open.instrument.kind === "synth";
  return `${open.side === "short" ? "Short" : perpLike ? "Long" : "Buy"} ${instrumentLabel(open.instrument)}${perpLike && (open.leverage ?? 1) > 1 ? ` ${open.leverage}×` : ""}`;
}

export type RunMode = "live" | "practice" | "alerts";

/** Start a strategy with real money, as practice (pretend money, real prices) or as alerts only, and jump to its run page. */
export function DeployPanel({ strategy, strategyId, source, compact = false, initialMode }: { strategy?: Strategy; strategyId?: string; /** What it was started from (credits the creator). */ source?: string; compact?: boolean; initialMode?: RunMode }) {
  const router = useRouter();
  const requireAuth = useRequireAuth();
  const auth = useAuth();
  const signedIn = auth.enabled && auth.authenticated;
  const venues = useTradingVenues();
  // Everything Jinx trades live goes through the user's Solana wallet; Phoenix perps also need the
  // wallet's Phoenix account (registered once, with USDC moved in).
  const onPhoenix = Boolean(strategy?.actions.some((a) => a.type === "open" && a.instrument.kind === "perp" && a.instrument.venue !== "hyperliquid"));
  const onPredictions = Boolean(strategy?.actions.some((a) => a.type === "open" && a.instrument.kind === "outcome" && a.instrument.venue === "jupiter"));
  // Waiting for money to arrive: keep looking, so the panel turns into Start by itself.
  const [awaitingUsdc, setAwaitingUsdc] = useState(false);
  const sol = useApi(signedIn ? () => api.solanaStatus() : null, [signedIn]);
  const phx = useApi(signedIn && onPhoenix ? () => api.phoenixStatus() : null, [signedIn, onPhoenix], { pollMs: awaitingUsdc ? 8_000 : 0 });
  const phxAccount = phx.data?.account ?? null;
  // Phoenix not set up on this server: the server answers when the run starts.
  const phxReady = !onPhoenix || Boolean(phx.error) || Boolean(phxAccount?.registered && phxAccount.canTrade);
  const phxNeedsUsdc = onPhoenix && phxReady && phxAccount != null && phxAccount.crossCollateralUsd < 1;
  const ready = !!sol.data?.ready && phxReady && !phxNeedsUsdc;
  const loadingStatus = (sol.loading && !sol.data) || (onPhoenix && phx.loading && !phx.data);
  // No cap unless the server sets one: people trade whatever amount they choose.
  const cap = sol.data?.maxAllocationUsd ?? null;
  // Perps trade from the Phoenix account's USDC; prediction markets from the wallet.
  const available = onPhoenix ? (phxAccount?.crossCollateralUsd ?? null) : null;
  const solBalance = sol.data?.balances?.sol ?? null;
  const walletUsd = sol.data?.balances?.usd ?? null;
  // Stated amounts need no budget: it's the amount itself plus room for fees and price moves.
  const stated = useMemo(() => statedSpend(strategy, sol.data?.solUsd ?? null), [strategy, sol.data?.solUsd]);
  const [customBudget, setCustomBudget] = useState(false);
  const autoBudget = stated && !customBudget ? Math.max(1, Math.ceil(stated.usd * 1.15 * 100) / 100) : null;
  // A tester can trade Solana before it opens for everyone: the server says so per user.
  const solOpen = Boolean(sol.data?.enabled);
  const blocker = useMemo(() => {
    const b = liveBlocker(strategy, venues && solOpen ? { ...venues, solana: true } : venues);
    if (b || !venues) return b;
    if (onPhoenix && !venues.phoenix) return "Phoenix perps open for real money soon.";
    if (onPredictions && !venues.predictions && !solOpen) return "Jupiter prediction markets open for real money soon.";
    return null;
  }, [strategy, venues, solOpen, onPhoenix, onPredictions]);

  const practice = useApi(() => api.practice(), [signedIn]);
  const practiceOn = Boolean(practice.data?.enabled);
  // Practice first for anyone who can't trade real money yet (not signed in, no wallet, no money in
  // it); Trade for everyone who can. What the person picks always wins.
  const funded = ready && (onPhoenix ? (available ?? 0) >= 10 : (walletUsd ?? 0) >= 1);
  const [picked, setPicked] = useState<RunMode | null>(initialMode ?? null);
  const mode: RunMode = picked ?? (blocker ? (practiceOn ? "practice" : "alerts") : funded || !practiceOn ? "live" : "practice");
  const setMode = setPicked;
  const [allocation, setAllocation] = useState(100);
  // How often the agent looks at the market is Jinx's job, not the user's: fast where prices move fast.
  const interval = useMemo(() => checkInterval(strategy), [strategy]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isLive = mode === "live";
  const isPractice = mode === "practice";
  const alerts = useApi(signedIn && mode === "alerts" ? () => api.alertsMe() : null, [signedIn, mode]);
  const practiceLeft = practice.data?.leftUsd ?? null;
  const limit = isPractice ? (practiceLeft ?? Infinity) : Math.min(cap ?? Infinity, available ?? Infinity);
  const max = Number.isFinite(limit) ? Math.max(10, limit) : Infinity;
  const now = useMemo(() => orderNow(strategy), [strategy]);
  const spend = autoBudget ?? Math.min(allocation, max);
  // Perps trade the budget from what's in the Phoenix account: never more than that.
  const short = isLive && available != null && spend > available + 0.01;
  // Keep looking while money is on its way, so the panel moves on by itself.
  useEffect(() => setAwaitingUsdc(phxNeedsUsdc), [phxNeedsUsdc]);

  // Signed out: remember what they were starting, sign in, then start it (practice and alerts only;
  // real money always waits for the person to look at the set-up first).
  const PENDING = "jinx:pending-start";
  const startKey = strategy ? `${strategy.name}|${strategy.thesis}` : strategyId ?? "";
  const deploy = async (over?: { mode: RunMode; allocation: number }) => {
    const m = over?.mode ?? mode, alloc = over?.allocation ?? allocation;
    const goLive = m === "live", goPractice = m === "practice";
    if (!signedIn && auth.enabled && !goLive) {
      try {
        sessionStorage.setItem(PENDING, JSON.stringify({ key: startKey, mode: m, allocation: alloc, at: Date.now() }));
      } catch {
        /* can't remember it: they press Start again after signing in */
      }
    }
    if (!requireAuth()) return;
    setBusy(true);
    setError(null);
    try {
      const rec = await api.deploy({
        strategy,
        strategyId,
        ...(source ? { source } : {}),
        intervalSec: interval,
        ...(goLive
          ? { mode: "live", allocationUsd: autoBudget ?? Math.min(alloc, max), confirm: "GO LIVE" }
          : goPractice
            ? { mode: "paper", allocationUsd: autoBudget ?? Math.min(alloc, max) }
            : { mode: "paper", alertsOnly: true, allocationUsd: 1000 }),
      });
      router.push(`/run?id=${encodeURIComponent(rec.id)}`);
    } catch (e) {
      setError(e instanceof ApiError && e.issues?.length ? e.issues.map((i) => `${i.path}: ${i.message}`).join("\n") : (e as Error).message);
      setBusy(false);
    }
  };

  // Back signed in with something pending for this strategy: start it now.
  useEffect(() => {
    if (!signedIn || busy) return;
    let p: { key: string; mode: RunMode; allocation: number; at: number } | null = null;
    try {
      p = JSON.parse(sessionStorage.getItem(PENDING) ?? "null");
    } catch {
      p = null;
    }
    if (!p || p.key !== startKey || Date.now() - p.at > 3_600_000 || p.mode === "live") return;
    try {
      sessionStorage.removeItem(PENDING);
    } catch {
      /* fine */
    }
    setPicked(p.mode);
    setAllocation(p.allocation);
    void deploy({ mode: p.mode, allocation: p.allocation });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signedIn, startKey]);

  const link = "font-medium text-ink underline decoration-line-2 underline-offset-4 hover:decoration-ink";
  const budgetUi = (
    <>
      {autoBudget != null && stated ? (
        <div className="mt-4 rounded-[10px] bg-paper-2 px-3.5 py-3">
          <div className="flex items-baseline justify-between gap-3">
            <span className="text-[13px] text-muted">Uses</span>
            <span className="tnum text-[15px] font-medium text-ink">
              {stated.text}
              {!/^\$/.test(stated.text) && <span className="font-normal text-muted"> ≈ ${stated.usd < 100 ? stated.usd.toFixed(2) : Math.round(stated.usd).toLocaleString("en-US")}</span>}
            </span>
          </div>
          <button type="button" onClick={() => (setCustomBudget(true), setAllocation(Math.max(10, Math.ceil(stated.usd * 2))))} className="mt-1.5 text-[12px] text-faint hover:text-ink">
            Set a budget instead
          </button>
        </div>
      ) : (
      <label className="mt-4 block">
        <span className="text-[13px] text-ink-2">Budget</span>
        <div className="mt-1.5 flex h-10 items-center rounded-[10px] border border-line-2 bg-card px-3 focus-within:border-ink/40">
          <span className="text-muted">$</span>
          <input
            inputMode="numeric"
            value={allocation.toLocaleString("en-US")}
            onChange={(e) => setAllocation(Math.min(max, Math.max(0, Number(e.target.value.replace(/[^\d]/g, "")) || 0)))}
            onBlur={() => setAllocation((a) => Math.max(10, a))}
            className="tnum w-full bg-transparent pl-1 text-[15px] text-ink outline-none"
            aria-label="Amount in USD"
          />
          {Number.isFinite(max) && (
            <button type="button" onClick={() => setAllocation(Math.floor(max))} className="shrink-0 text-[12.5px] text-muted hover:text-ink">
              Max
            </button>
          )}
        </div>
        <span className="mt-1 block text-[12px] leading-relaxed text-faint">
          The most this strategy can put into trades; nothing moves until a rule fires.{cap != null ? ` Up to $${cap.toLocaleString("en-US")} per strategy.` : ""}
        </span>
      </label>
      )}
    </>
  );

  return (
    <Card className={compact ? "p-4" : "p-5"}>
      <div className="text-[15px] font-semibold tracking-[-0.015em] text-ink">Run this strategy</div>
      <div className="mt-3">
        <Segmented
          label="How it runs"
          value={mode}
          options={[
            ["live", "Trade", Boolean(blocker)],
            ...(practiceOn ? ([["practice", "Practice"]] as const) : []),
            ["alerts", "Alerts only"],
          ]}
          onChange={(m) => {
            setMode(m);
            setError(null);
          }}
        />
      </div>

      {isLive ? (
        !signedIn ? (
          <p className="mt-3 text-[13.5px] leading-relaxed text-muted">Trades with real money from your own Solana wallet. Sign in to set it up.</p>
        ) : loadingStatus ? (
          <div className="mt-4 h-24 animate-pulse rounded-[10px] bg-paper-2" />
        ) : !ready ? (
          <div className="mt-3 rounded-[10px] bg-paper-2 p-4">
            <p className="text-[13.5px] font-medium text-ink">{!sol.data?.ready ? "Set up your Solana trading wallet" : phxNeedsUsdc ? "Add USDC to your Phoenix account" : "Connect your wallet to Phoenix"}</p>
            <p className="mt-1 text-[13px] leading-relaxed text-muted">
              {!sol.data?.ready
                ? "Your Solana wallet is made for you. Let Jinx trade from it and add some funds, about a minute."
                : phxNeedsUsdc
                  ? "Perps trade from your Phoenix account. Move USDC into it from your wallet on the Wallets page; this updates by itself once it has arrived."
                  : "One signature on the Wallets page registers your wallet with Phoenix. Then move USDC into your Phoenix account."}
            </p>
            <Link href="/wallets" className="mt-3 inline-flex h-9 items-center rounded-[10px] bg-ink px-3.5 text-[14px] font-medium text-paper hover:bg-ink/85">
              Set up trading
            </Link>
          </div>
        ) : (
          <>
            <p className="mt-3 text-[13.5px] leading-relaxed text-muted">
              {onPhoenix ? "Real orders on Phoenix, from your own wallet." : "Real trades from your own Solana wallet."}
              {!onPhoenix && solBalance != null && (
                <>
                  {" "}
                  Your wallet: <span className="tnum text-ink-2">{solBalance.toFixed(3)} SOL</span>
                  {walletUsd != null && <span className="tnum text-ink-2"> (≈ ${walletUsd < 100 ? walletUsd.toFixed(2) : Math.round(walletUsd).toLocaleString("en-US")})</span>}.
                </>
              )}
              {available != null && (
                <>
                  {" "}
                  <span className="tnum text-ink-2">${Math.floor(available).toLocaleString("en-US")}</span> available on Phoenix.
                </>
              )}
            </p>
            {budgetUi}
          </>
        )
      ) : isPractice ? (
        <>
          <p className="mt-3 text-[13.5px] leading-relaxed text-muted">
            Pretend money, real prices. Every trade is simulated at live prices with fees included, and nothing real is bought or sold.
            {signedIn && practice.data && (
              <>
                {" "}
                <span className="tnum text-ink-2">${Math.floor(practice.data.leftUsd).toLocaleString("en-US")}</span> of your ${practice.data.budgetUsd.toLocaleString("en-US")} practice money left.
              </>
            )}
          </p>
          {budgetUi}
        </>
      ) : (
        <p className="mt-3 text-[13.5px] leading-relaxed text-muted">
          Nothing is bought or sold. You get a message the moment a rule would trade.
          {signedIn && alerts.data && !alerts.data.telegram && (
            <>
              {" "}
              <Link href="/settings" className={link}>
                Connect Telegram
              </Link>{" "}
              to get them on your phone.
            </>
          )}
        </p>
      )}

      {short && !blocker && (
        <p className="mt-3 rounded-[10px] bg-[var(--trigger-soft)] px-3 py-2.5 text-[13px] leading-relaxed text-ink-2">
          {`You have $${(available ?? 0).toFixed(2)} free in your Phoenix account. Lower the amount or add money first.`}
        </p>
      )}
      {blocker && isLive && <p className="mt-3 rounded-[10px] bg-[var(--trigger-soft)] px-3 py-2.5 text-[13px] leading-relaxed text-ink-2">{blocker} You can practice it or run it as alerts in the meantime.</p>}

      {error && <p className="mt-3 whitespace-pre-wrap rounded-[10px] bg-[var(--short-soft)] px-3 py-2.5 text-[13px] text-short">{error}</p>}

      {isLive && !signedIn ? (
        <Btn onClick={() => requireAuth()} className="mt-5 h-10 w-full">
          Sign in to trade
        </Btn>
      ) : (!isLive || ready) && (
        <Btn onClick={() => void deploy()} disabled={busy || short} className="mt-5 h-11 w-full text-[15px]">
          {busy
            ? "Starting…"
            : isPractice
              ? !signedIn && auth.enabled
                ? "Run it in practice, free"
                : now && stated
                  ? `Practice: ${now} for ${stated.text}`
                  : "Start practicing"
            : !isLive
              ? "Start alerts"
              : now && stated
                ? `${now} for ${stated.text}`
                : autoBudget != null
                  ? "Start trading"
                  : `Start trading with $${Math.min(allocation, max).toLocaleString("en-US")}`}
        </Btn>
      )}
      <p className="mt-2.5 text-center text-[12.5px] leading-relaxed text-faint">
        {isLive && ready ? (
          <>
            {`${now ? "Trades right away with" : "Trades"} real money from your wallet, and you can lose it. Stop any time. `}
            <a href="/risk" target="_blank" className="underline decoration-line-2 underline-offset-2 hover:text-ink">
              The risks
            </a>
          </>
        )
          : isLive
            ? "Pause or stop any time. Stopping closes every position the strategy holds."
            : isPractice
              ? !signedIn && auth.enabled
                ? "Sign in with email, X or a wallet. No money needed, and it starts right after."
                : "Pretend money only. When you like how it trades, you can run it with real money."
              : "Pause or stop any time."}
      </p>
    </Card>
  );
}
