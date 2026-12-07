"use client";
import Link from "next/link";
import { useEffect, useState } from "react";
import { brand } from "@/config/brand";
import { api, ApiError, type BoardRow, type FeedItem, type ProfileCard, type TradeItemView, type TraderStatsView } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useApi, fmtPct, ago } from "@/lib/use-api";
import { Btn, Card, Empty } from "@/components/app/AppShell";

/** Jinx's social side: profiles people chose to make, follows, the trader board and the feed. */

export const profileHref = (username: string) => `/u?name=${encodeURIComponent(username)}`;
const tone = (v: number | null | undefined) => (v == null ? "text-faint" : v > 0 ? "text-long" : v < 0 ? "text-short" : "text-muted");
const money = (v: number) => `${v < 0 ? "−" : v > 0 ? "+" : ""}$${Math.abs(v) >= 1000 ? Math.round(Math.abs(v)).toLocaleString("en-US") : Math.abs(v).toFixed(2)}`;
const plain = (v: number) => `$${Math.abs(v) >= 1000 ? Math.round(v).toLocaleString("en-US") : v.toFixed(2)}`;

export function Avatar({ src, name, size = 36 }: { src: string | null; name: string; size?: number }) {
  const [broken, setBroken] = useState(false);
  if (src && !broken)
    // eslint-disable-next-line @next/next/no-img-element
    return <img src={src} alt="" width={size} height={size} onError={() => setBroken(true)} className="shrink-0 rounded-full object-cover" style={{ width: size, height: size }} />;
  return (
    <span className="grid shrink-0 place-items-center rounded-full bg-paper-2 font-medium text-ink-2" style={{ width: size, height: size, fontSize: size * 0.42 }}>
      {name.slice(0, 1).toUpperCase()}
    </span>
  );
}

/** The X account linked to this Jinx account matches the profile. */
export function Verified({ x }: { x: string | null }) {
  if (!x) return null;
  return (
    <span title={`Verified: @${x} on X`} className="inline-flex shrink-0 items-center">
      <svg width="15" height="15" viewBox="0 0 24 24" aria-label="verified">
        <path d="M12 2l2.4 1.8 3-.3 1 2.8 2.6 1.6-.6 3 1.6 2.6-2 2.2.1 3-2.9.9-1.4 2.7-2.9-.8L12 22l-2.4-1.8-3 .3-1-2.8L3 16.1l.6-3L2 10.5l2-2.2-.1-3 2.9-.9L8.2 1.7l2.9.8z" fill="#1d9bf0" />
        <path d="M7.6 12.3l3 3 5.8-6.4" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </span>
  );
}

export function FollowButton({ username, following, onChange }: { username: string; following: boolean; onChange?: (following: boolean, followers: number) => void }) {
  const auth = useAuth();
  const [busy, setBusy] = useState(false);
  const [on, setOn] = useState(following);
  useEffect(() => setOn(following), [following]);
  return (
    <Btn
      variant={on ? "ghost" : "ink"}
      disabled={busy}
      onClick={async () => {
        if (auth.enabled && !auth.authenticated) return auth.login();
        setBusy(true);
        try {
          const r = on ? await api.unfollow(username) : await api.follow(username);
          setOn(r.following);
          onChange?.(r.following, r.followers);
        } finally {
          setBusy(false);
        }
      }}
    >
      {on ? "Following" : "Follow"}
    </Btn>
  );
}

export function PersonLine({ p, right }: { p: Pick<ProfileCard, "username" | "display" | "avatar" | "xHandle">; right?: React.ReactNode }) {
  return (
    <div className="flex min-w-0 items-center gap-3">
      <Avatar src={p.avatar} name={p.display || p.username} />
      <div className="min-w-0">
        <div className="flex items-center gap-1.5">
          <Link href={profileHref(p.username)} className="truncate text-[14.5px] font-medium text-ink hover:underline">
            {p.display || p.username}
          </Link>
          <Verified x={p.xHandle} />
        </div>
        <div className="truncate text-[12.5px] text-muted">@{p.username}</div>
      </div>
      {right}
    </div>
  );
}

/** Find people by username, name or X handle. */
export function UserSearch() {
  const [q, setQ] = useState("");
  const [rows, setRows] = useState<ProfileCard[] | null>(null);
  useEffect(() => {
    const s = q.trim();
    if (s.length < 2) return setRows(null);
    const t = setTimeout(() => void api.searchProfiles(s).then((r) => setRows(r.profiles)).catch(() => setRows([])), 220);
    return () => clearTimeout(t);
  }, [q]);
  return (
    <div className="relative w-full max-w-[360px]">
      <input
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder="Search traders and creators"
        className="h-9 w-full rounded-[10px] border border-line-2 bg-card px-3 text-[14px] text-ink outline-none placeholder:text-faint focus:border-ink/40"
      />
      {rows && (
        <Card className="absolute left-0 right-0 top-11 z-20 max-h-[360px] overflow-auto p-2 shadow-lg">
          {rows.length ? (
            rows.map((p) => (
              <div key={p.username} className="rounded-[8px] px-2 py-2 hover:bg-paper-2">
                <PersonLine p={p} right={<span className="ml-auto shrink-0 text-[12.5px] text-faint">{p.followers} followers</span>} />
              </div>
            ))
          ) : (
            <div className="px-2 py-3 text-[13.5px] text-muted">No one by that name yet.</div>
          )}
        </Card>
      )}
    </div>
  );
}

/** A window's result: PnL in dollars (when shown), return, win rate, trades. */
export function StatsGrid({ s }: { s: TraderStatsView }) {
  const items: [string, React.ReactNode, string][] = [
    ["PnL", s.pnlUsd != null ? money(s.pnlUsd) : "Hidden", tone(s.pnlUsd)],
    ["Return", s.returnPct != null ? fmtPct(s.returnPct, Math.abs(s.returnPct) >= 10 ? 1 : 2) : "—", tone(s.returnPct)],
    ["Win rate", s.closed ? `${Math.round((s.won / s.closed) * 100)}%` : "—", "text-ink"],
    ["Trades", String(s.trades), "text-ink"],
  ];
  return (
    <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
      {items.map(([k, v, cls]) => (
        <div key={k}>
          <div className="text-[12px] uppercase tracking-[0.08em] text-faint">{k}</div>
          <div className={`tnum mt-1 text-[20px] font-semibold ${cls}`}>{v}</div>
        </div>
      ))}
    </div>
  );
}

export function TradeLine({ t, who }: { t: TradeItemView; who?: React.ReactNode }) {
  const pnl = t.pnlUsd == null ? null : t.usd == null ? (t.pnlUsd > 0 ? "in profit" : t.pnlUsd < 0 ? "at a loss" : "even") : money(t.pnlUsd);
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-3">
      <div className="min-w-0">
        <div className="text-[14px] text-ink">
          {who}
          <span className={t.kind === "buy" ? "text-long" : "text-ink"}>{t.kind === "buy" ? (t.side === "short" ? "Shorted" : t.side === "long" ? "Longed" : "Bought") : "Sold"}</span> <span className="font-medium">{t.name}</span>
          {t.usd != null && t.kind === "buy" && <span className="text-muted"> · {plain(t.usd)}</span>}
          {t.kind === "sell" && <span className="text-muted"> · {t.reason}</span>}
          {pnl && <span className={`font-medium ${tone(t.pnlUsd)}`}> · {pnl}</span>}
        </div>
        <div className="truncate text-[12.5px] text-faint">
          in “{t.strategyName}” · {ago(t.at)}
        </div>
      </div>
      {t.sourceId && (
        <Link href={`/strategy?id=${encodeURIComponent(t.sourceId)}`} className="shrink-0 text-[13px] font-medium text-ink-2 hover:text-ink">
          Run the same →
        </Link>
      )}
    </div>
  );
}

/** Traders who show their results, by PnL or return, over 7 or 30 days. */
export function TraderBoard() {
  const [days, setDays] = useState<7 | 30>(7);
  const [sort, setSort] = useState<"pnl" | "return">("pnl");
  const q = useApi(() => api.traderBoard(days, sort), [days, sort], { pollMs: 60_000 });
  const rows: BoardRow[] = q.data?.rows ?? [];
  const seg = (on: boolean) => `h-8 rounded-[8px] px-3 text-[13px] transition-colors ${on ? "bg-paper-2 font-medium text-ink" : "text-muted hover:text-ink"}`;
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        {([7, 30] as const).map((d) => (
          <button key={d} className={seg(days === d)} onClick={() => setDays(d)}>
            {d} days
          </button>
        ))}
        <span className="mx-1 h-4 w-px bg-line" />
        {(
          [
            ["pnl", "Most made"],
            ["return", "Best return"],
          ] as const
        ).map(([k, l]) => (
          <button key={k} className={seg(sort === k)} onClick={() => setSort(k)}>
            {l}
          </button>
        ))}
      </div>
      {!q.data ? (
        <Card className="p-6 text-[14px] text-muted">{q.error ? "Couldn’t load the board." : "Loading…"}</Card>
      ) : !rows.length ? (
        <Empty title="No traders on the board yet" sub={`Make a profile in Settings and trade at least $${q.data.minInvestedUsd} with real money to show up here.`} />
      ) : (
        <Card className="divide-y divide-line">
          {rows.map((r) => (
            <div key={r.username} className="flex items-center gap-4 px-4 py-3">
              <span className="tnum w-6 shrink-0 text-[14px] text-faint">{r.rank}</span>
              <div className="min-w-0 flex-1">
                <PersonLine p={r} />
              </div>
              <div className="tnum hidden w-20 text-right text-[13px] text-muted sm:block">{r.stats.trades} trades</div>
              <div className={`tnum w-24 text-right text-[15px] font-semibold ${tone(r.stats.pnlUsd ?? r.stats.returnPct)}`}>{r.stats.pnlUsd != null ? money(r.stats.pnlUsd) : "—"}</div>
              <div className={`tnum w-20 text-right text-[14px] ${tone(r.stats.returnPct)}`}>{r.stats.returnPct != null ? fmtPct(r.stats.returnPct, 1) : "—"}</div>
            </div>
          ))}
        </Card>
      )}
      <p className="text-[12.5px] text-faint">Only people who made a profile and chose to show their results. Real money only, at least ${q.data?.minInvestedUsd ?? 50} traded in the window.</p>
    </div>
  );
}

/** What the people you follow did lately. */
export function FollowingFeed() {
  const auth = useAuth();
  const q = useApi(auth.enabled && !auth.authenticated ? null : () => api.feed(), [auth.authenticated], { pollMs: 60_000 });
  if (auth.enabled && !auth.authenticated) return <Empty title="Sign in to follow people" sub="Follow traders and creators to see their trades and new strategies here, and in Telegram." action={<Btn onClick={auth.login}>Sign in</Btn>} />;
  if (!q.data) return <Card className="p-6 text-[14px] text-muted">{q.error ? "Couldn’t load your feed." : "Loading…"}</Card>;
  if (!q.data.following) return <Empty title="You don’t follow anyone yet" sub="Find traders on the board above or search for someone, then tap Follow." />;
  if (!q.data.items.length) return <Empty title="Nothing new yet" sub="Trades and new strategies from the people you follow show up here." />;
  return (
    <Card className="divide-y divide-line px-4">
      {q.data.items.map((it: FeedItem, i) =>
        it.type === "trade" ? (
          <TradeLine
            key={i}
            t={it.trade}
            who={
              <Link href={profileHref(it.who.username)} className="mr-1 font-medium text-ink hover:underline">
                @{it.who.username}
              </Link>
            }
          />
        ) : (
          <div key={i} className="flex flex-wrap items-center justify-between gap-2 py-3">
            <div className="min-w-0 text-[14px] text-ink">
              <Link href={profileHref(it.who.username)} className="font-medium hover:underline">
                @{it.who.username}
              </Link>{" "}
              published <span className="font-medium">“{it.strategy.name}”</span>
              <div className="text-[12.5px] text-faint">{it.strategy.summary ?? ""} {ago(it.at)}</div>
            </div>
            <Link href={`/strategy?id=${encodeURIComponent(it.strategy.id)}`} className="shrink-0 text-[13px] font-medium text-ink-2 hover:text-ink">
              Open →
            </Link>
          </div>
        ),
      )}
    </Card>
  );
}

/** Settings: claim a username and choose what the profile shows. */
export function ProfileSettings() {
  const q = useApi(() => api.myProfile(), []);
  const [form, setForm] = useState({ username: "", display: "", bio: "", showResults: true, showDollars: true });
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const p = q.data?.profile ?? null;
  useEffect(() => {
    if (!q.data) return;
    const s = q.data.settings;
    setForm({
      username: p?.username ?? q.data.xHandle?.toLowerCase().replace(/[^a-z0-9_]/g, "") ?? "",
      display: p?.display ?? "",
      bio: p?.bio ?? "",
      showResults: s?.showResults ?? true,
      showDollars: s?.showDollars ?? true,
    });
  }, [q.data, p]);
  if (!q.data) return <div className="px-5 py-4 text-[13.5px] text-muted">{q.error ? "Couldn’t load your profile." : "Loading…"}</div>;
  const field = "h-9 w-full rounded-[10px] border border-line-2 bg-card px-3 text-[14px] text-ink outline-none placeholder:text-faint focus:border-ink/40";
  const save = async () => {
    setBusy(true);
    setMsg(null);
    try {
      await api.saveProfile(form);
      await q.refresh();
      setMsg({ ok: true, text: p ? "Saved." : "Your profile is live." });
    } catch (e) {
      setMsg({ ok: false, text: e instanceof ApiError ? e.message : "Couldn’t save it." });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-4 px-5 py-4">
      <p className="text-[13.5px] leading-relaxed text-muted">
        {p ? (
          <>
            Your profile is public at{" "}
            <Link href={profileHref(p.username)} className="font-medium text-ink hover:underline">
              {brand.domain}/@{p.username}
            </Link>
            .
          </>
        ) : (
          "Optional. Claim a username to get a public profile: people can find you, follow you and see what you choose to show. Without one, nothing about you is ever shown."
        )}
        {q.data.xHandle ? ` Your X account @${q.data.xHandle} gets you the verified mark.` : " Connect X (below) to get the verified mark and claim your X name."}
      </p>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="space-y-1">
          <span className="text-[12.5px] text-muted">Username</span>
          <input className={field} value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, "") })} placeholder="yourname" maxLength={20} />
        </label>
        <label className="space-y-1">
          <span className="text-[12.5px] text-muted">Display name</span>
          <input className={field} value={form.display} onChange={(e) => setForm({ ...form, display: e.target.value })} placeholder="Optional" maxLength={40} />
        </label>
        <label className="space-y-1 sm:col-span-2">
          <span className="text-[12.5px] text-muted">Bio</span>
          <input className={field} value={form.bio} onChange={(e) => setForm({ ...form, bio: e.target.value })} placeholder="What you trade, in a line" maxLength={160} />
        </label>
      </div>
      {(
        [
          ["showResults", "Show my results", "Your live PnL, return, win rate and trades (real money only)"],
          ["showDollars", "Show dollar amounts", "Off: only percent and whether a trade made or lost money"],
        ] as const
      ).map(([k, t, sub]) => (
        <label key={k} className="flex cursor-pointer items-start justify-between gap-4">
          <span>
            <span className="block text-[14px] text-ink">{t}</span>
            <span className="block text-[13px] text-muted">{sub}</span>
          </span>
          <input type="checkbox" checked={form[k]} onChange={(e) => setForm({ ...form, [k]: e.target.checked })} className="mt-1 h-4 w-4 accent-current" />
        </label>
      ))}
      <div className="flex flex-wrap items-center gap-2">
        <Btn onClick={save} disabled={busy || form.username.length < 3}>
          {busy ? "Saving…" : p ? "Save" : "Claim username"}
        </Btn>
        {p && (
          <Btn
            variant="quiet"
            disabled={busy}
            onClick={async () => {
              if (!window.confirm("Delete your profile? Your username is freed and your followers are removed.")) return;
              await api.deleteProfile();
              await q.refresh();
            }}
          >
            Delete profile
          </Btn>
        )}
        {msg && <span className={`text-[13.5px] ${msg.ok ? "text-long" : "text-short"}`}>{msg.text}</span>}
      </div>
    </div>
  );
}
