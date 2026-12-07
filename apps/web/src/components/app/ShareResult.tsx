"use client";
import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import type { Strategy } from "@jinx/strategy";
import { api, API_URL, type FilmStatus } from "@/lib/api";
import { describeStrategy } from "@/lib/strategy-view";
import { useRequireAuth } from "@/lib/auth";
import { Btn } from "@/components/app/AppShell";

type Card = { id: string; url: string; image: string; receipt: string; returnPct: number; practice: boolean; amounts: boolean };
type Style = "print" | "receipt" | "film";
type FilmTrade = { positionId: string; side: "long" | "short"; market: string; leverage: number; pct: number; closedAt: number };
type Film = { id: string; status: FilmStatus; error?: string; video: string | null };
const STYLE_KEY = "jinx:card-style";

const pct = (v: number) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toFixed(Math.abs(v) >= 10 ? 1 : 2)}%`;

/**
 * "Share result": freezes the run's return (percent only, never amounts) into a card with its own
 * link. The link previews as the card on X and opens the same strategy for whoever clicks it.
 */
export function ShareResult({ id, name, strategy }: { id: string; name: string; strategy?: Strategy }) {
  const requireAuth = useRequireAuth();
  const [open, setOpen] = useState(false);
  const [card, setCard] = useState<Card | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [style, setStyleState] = useState<Style>(() => {
    try {
      const v = localStorage.getItem(STYLE_KEY);
      return v === "receipt" || v === "film" ? v : "print";
    } catch {
      return "print";
    }
  });
  const [amounts, setAmounts] = useState(false);
  // Film: the run's closed trades, the one chosen, and the film being made of it.
  const [trades, setTrades] = useState<FilmTrade[] | null>(null);
  const [tradeId, setTradeId] = useState<string | null>(null);
  const [film, setFilm] = useState<Film | null>(null);
  const [filmError, setFilmError] = useState<string | null>(null);
  const filmReq = useRef(0);
  const setStyle = (s: Style) => {
    setStyleState(s);
    setLoaded(false);
    try {
      localStorage.setItem(STYLE_KEY, s);
    } catch {
      /* fine */
    }
  };

  const make = async (showAmounts: boolean) => {
    setCard(null);
    setError(null);
    setNote(null);
    setLoaded(false);
    try {
      setCard(await api.resultCard(id, showAmounts));
    } catch (e) {
      setError((e as { status?: number }).status === 403 ? "Only the owner of this run can share it." : (e as Error).message);
    }
  };
  const start = async () => {
    if (!requireAuth()) return;
    setOpen(true);
    setAmounts(false);
    await make(false);
  };
  const toggleAmounts = () => {
    const next = !amounts;
    setAmounts(next);
    void make(next);
    if (style === "film" && tradeId) void makeFilm(tradeId, next);
  };
  const imageUrl = card ? (style === "receipt" ? card.receipt : card.image) : null;

  // The rules in the app's own words, so the film says why the trade opened.
  const ruleTexts = (): Record<string, string> => {
    if (!strategy) return {};
    const out: Record<string, string> = {};
    for (const r of describeStrategy(strategy).rules) {
      if (!strategy.triggers.some((t) => t.id === r.id) || !r.when.length) continue;
      if (r.when[0] === "Right away") {
        out[r.id] = "Right away, as you asked";
        continue;
      }
      out[r.id] = `When ${r.when.join(r.match === "any" ? " or " : " and ")}`.slice(0, 240);
    }
    return out;
  };
  const makeFilm = async (positionId: string | null, showAmounts: boolean) => {
    const n = ++filmReq.current;
    setFilm(null);
    setFilmError(null);
    try {
      const r = await api.makeFilm(id, { ...(positionId ? { positionId } : {}), showAmounts, rules: ruleTexts() });
      if (n !== filmReq.current) return;
      setFilm({ id: r.id, status: r.status, error: r.error, video: null });
    } catch (e) {
      if (n === filmReq.current) setFilmError((e as Error).message);
    }
  };
  // Films render on the server: ask how it's going until it's done.
  useEffect(() => {
    if (!film || film.status === "done" || film.status === "failed") return;
    const n = filmReq.current;
    const t = setTimeout(async () => {
      try {
        const r = await api.film(film.id);
        if (n === filmReq.current) setFilm({ id: film.id, ...r });
      } catch {
        if (n === filmReq.current) setFilm({ ...film });
      }
    }, 2000);
    return () => clearTimeout(t);
  }, [film]);
  useEffect(() => {
    if (!open || style !== "film" || trades) return;
    api
      .filmTrades(id)
      .then((r) => {
        setTrades(r.trades);
        const first = r.trades[0]?.positionId ?? null;
        setTradeId(first);
        if (first) void makeFilm(first, amounts);
      })
      .catch((e) => setFilmError((e as Error).message));
  }, [open, style]); // eslint-disable-line react-hooks/exhaustive-deps
  const videoUrl = film?.status === "done" && film.video ? `${API_URL}${film.video}` : null;
  const filmBlob = async () => new File([await fetch(videoUrl!).then((r) => r.blob())], `jinx-trade-${film!.id}.mp4`, { type: "video/mp4" });
  const shareFilm = async () => {
    try {
      const file = await filmBlob();
      if (navigator.canShare?.({ files: [file] })) await navigator.share({ files: [file], text: `${name} on Jinx` });
      else setNote("Your browser can’t share files: use Download instead.");
    } catch (e) {
      if ((e as Error).name !== "AbortError") setNote("Couldn’t share the film: use Download instead.");
    }
  };
  const downloadFilm = async () => {
    try {
      const file = await filmBlob();
      const a = document.createElement("a");
      a.href = URL.createObjectURL(file);
      a.download = file.name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
    } catch {
      setNote("Couldn’t download the film. Try again in a moment.");
    }
  };
  const canShareFiles = typeof navigator !== "undefined" && typeof navigator.canShare === "function";
  useEffect(() => {
    if (!open) return;
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [open]);

  const text = card
    ? card.practice
      ? `My practice run of “${name}” on Jinx is ${card.returnPct >= 0 ? "up" : "down"} ${pct(card.returnPct).replace(/^[+−]/, "")}.`
      : `“${name}” on Jinx is ${card.returnPct >= 0 ? "up" : "down"} ${pct(card.returnPct).replace(/^[+−]/, "")} so far.`
    : "";
  const post = () => card && window.open(`https://x.com/intent/post?text=${encodeURIComponent(`${text}\n\n${card.url}`)}`, "_blank", "noopener");
  const copyLink = async () => {
    if (!card) return;
    await navigator.clipboard.writeText(card.url);
    setNote("Link copied.");
  };
  const copyImage = async () => {
    if (!card) return;
    try {
      const blob = await fetch(imageUrl!).then((r) => r.blob());
      await navigator.clipboard.write([new ClipboardItem({ [blob.type || "image/png"]: blob })]);
      setNote("Image copied. Paste it into your post.");
    } catch {
      setNote("Your browser didn’t allow copying the image: use Download instead.");
    }
  };

  return (
    <>
      <Btn variant="quiet" onClick={start}>
        Share result
      </Btn>
      <AnimatePresence>
        {open && (
          <motion.div
            className="fixed inset-0 z-50 grid place-items-center bg-black/60 px-4 backdrop-blur-[2px]"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={() => setOpen(false)}
          >
            <motion.div
              role="dialog"
              aria-label="Share this run’s result"
              className="w-full max-w-[640px] rounded-[16px] border border-line bg-card p-5 shadow-2xl"
              initial={{ y: 16, opacity: 0 }}
              animate={{ y: 0, opacity: 1 }}
              exit={{ y: 8, opacity: 0 }}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-baseline justify-between gap-4">
                <div className="text-[16px] font-semibold tracking-[-0.015em] text-ink">Share the result</div>
                <button onClick={() => setOpen(false)} className="text-[13.5px] text-muted hover:text-ink">
                  Close
                </button>
              </div>
              <p className="mt-1.5 text-[13.5px] leading-relaxed text-muted">
                {style === "film"
                  ? `A short film of one closed trade: why it opened, the price on the way, and the result after fees${amounts ? ", with the amounts" : ""}.`
                  : `The card shows the return in percent${amounts ? " and the amounts" : ""}. Whoever opens the link can run the same strategy.`}
              </p>
              <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
                <div className="inline-flex rounded-[9px] bg-paper-2 p-0.5" role="tablist" aria-label="Card style">
                  {(
                    [
                      ["print", "Print"],
                      ["receipt", "Receipt"],
                      ["film", "Film"],
                    ] as const
                  ).map(([s, label]) => (
                    <button
                      key={s}
                      role="tab"
                      aria-selected={style === s}
                      onClick={() => setStyle(s)}
                      className={`rounded-[7px] px-3.5 py-1.5 text-[13.5px] transition-colors ${style === s ? "bg-[var(--raised)] font-medium text-ink shadow-[0_1px_2px_rgba(0,0,0,0.08)]" : "text-ink-2 hover:text-ink"}`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <button onClick={toggleAmounts} role="switch" aria-checked={amounts} className="inline-flex items-center gap-2.5 text-[13.5px] text-ink-2 hover:text-ink">
                  <span className={`relative h-5 w-9 rounded-full transition-colors ${amounts ? "bg-long" : "bg-line-2"}`}>
                    <span className={`absolute top-0.5 h-4 w-4 rounded-full bg-white shadow transition-[left] ${amounts ? "left-[18px]" : "left-0.5"}`} />
                  </span>
                  Show amounts
                </button>
              </div>
              {style === "film" ? (
                <>
                  {trades && trades.length > 1 && (
                    <label className="mt-4 flex items-center gap-3 text-[13.5px] text-ink-2">
                      Trade
                      <select
                        value={tradeId ?? ""}
                        onChange={(e) => {
                          setTradeId(e.target.value);
                          void makeFilm(e.target.value, amounts);
                        }}
                        className="h-9 flex-1 rounded-[9px] border border-line-2 bg-card px-2.5 text-[13.5px] text-ink outline-none"
                      >
                        {trades.map((t) => (
                          <option key={t.positionId} value={t.positionId}>
                            {`${t.side === "long" ? "Long" : "Short"} ${t.market}${t.leverage > 1 ? ` ${t.leverage}×` : ""} · ${pct(t.pct)} · ${new Date(t.closedAt).toLocaleDateString("en-US", { month: "short", day: "numeric" })}`}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  <div className="relative mx-auto mt-4 aspect-square w-full max-w-[400px] overflow-hidden rounded-[10px] border border-line bg-[#0c0c0d]">
                    {videoUrl ? (
                      <video key={videoUrl} src={videoUrl} className="h-full w-full" autoPlay muted loop playsInline controls />
                    ) : filmError || film?.status === "failed" || (trades && !trades.length) ? (
                      <div className="absolute inset-0 grid place-items-center px-8 text-center text-[14px] leading-relaxed text-[#a3a29d]">
                        {trades && !trades.length ? "A film is made of a closed trade. This run hasn’t closed one yet." : (filmError ?? film?.error ?? "The film couldn’t be made. Try again.")}
                      </div>
                    ) : (
                      <div className="absolute inset-0 grid place-items-center text-center">
                        <div>
                          <div className="mx-auto h-1 w-28 overflow-hidden rounded-full bg-white/10"><div className="h-full w-1/3 animate-[filmbar_1.4s_ease-in-out_infinite] rounded-full bg-[#f4f3ef]/70" /></div>
                          <div className="mt-4 text-[13.5px] text-[#a3a29d]">{film?.status === "queued" ? "Waiting for its turn…" : "Making your film, about 20 seconds…"}</div>
                        </div>
                      </div>
                    )}
                  </div>
                  <style>{`@keyframes filmbar{0%{transform:translateX(-110%)}100%{transform:translateX(330%)}}`}</style>
                  <div className="mt-4 flex flex-wrap items-center gap-2">
                    {canShareFiles && (
                      <Btn onClick={shareFilm} disabled={!videoUrl}>
                        Share
                      </Btn>
                    )}
                    <Btn variant={canShareFiles ? "ghost" : undefined} onClick={downloadFilm} disabled={!videoUrl}>
                      Download
                    </Btn>
                    <span className="ml-auto text-[13px] text-muted">Add it to your post on X.</span>
                  </div>
                </>
              ) : (
                <>
              <div className="relative mt-4 aspect-[1200/630] overflow-hidden rounded-[10px] border border-line bg-paper-2">
                {card && (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img key={imageUrl} src={imageUrl!} alt={`${name}: ${pct(card.returnPct)}`} className={`h-full w-full transition-opacity ${loaded ? "opacity-100" : "opacity-0"}`} onLoad={() => setLoaded(true)} />
                )}
                {!loaded && !error && <div className="absolute inset-0 animate-pulse bg-paper-2" />}
                {error && <div className="absolute inset-0 grid place-items-center px-6 text-center text-[14px] text-short">{error}</div>}
              </div>
              <div className="mt-4 flex flex-wrap gap-2">
                <Btn onClick={post} disabled={!card}>
                  Post on X
                </Btn>
                <Btn variant="ghost" onClick={copyImage} disabled={!card}>
                  Copy image
                </Btn>
                <Btn variant="ghost" onClick={copyLink} disabled={!card}>
                  Copy link
                </Btn>
                {card && (
                  <a href={imageUrl!} download={`jinx-result-${card.id}${style === "receipt" ? "-receipt" : ""}.png`} className="ml-auto self-center text-[13.5px] text-muted underline decoration-line-2 underline-offset-4 hover:text-ink">
                    Download
                  </a>
                )}
              </div>
                </>
              )}
              {note && <p className="mt-3 text-[13px] text-muted">{note}</p>}
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
}
