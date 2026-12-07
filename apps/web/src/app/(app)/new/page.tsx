"use client";
import { Suspense, useEffect, useRef, useState } from "react";
import { brand } from "@/config/brand";
import { useSearchParams } from "next/navigation";
import { motion } from "motion/react";
import Link from "next/link";
import type { Strategy } from "@jinx/strategy";
import { api, ApiError, type GenerateProgress, type GenerateResult, type LibraryEntry } from "@/lib/api";
import { PublishDialog } from "@/components/app/Creators";
import { useRequireAuth } from "@/lib/auth";
import { PageHeader, Card, Btn } from "@/components/app/AppShell";
import { StrategyRules } from "@/components/app/StrategyRules";
import { StrategyCanvas } from "@/components/app/StrategyCanvas";
import { DeployPanel } from "@/components/app/DeployPanel";
import { BacktestPanel } from "@/components/app/BacktestPanel";
import { IconSend, IconCheck, IconImage, IconX } from "@/components/graph/icons";
import { takeIdeaImages, toIdeaImage, type IdeaImage } from "@/lib/idea-image";

const SUGGESTIONS = [
  "Long SOL 3x with $100 now. 10% stop.",
  "Open a 20x ETH long with $50 if ETH breaks $1,600 and funding stays under 0.01% an hour. 20% stop.",
  "If the Fear & Greed index reaches 20, open a 20x long on ETH and a 20x long on BTC with $100 on each.",
  "Short BTC 2x with $100 if it falls 4% in a day and funding turns negative. Take profit at 6%.",
  "Buy YES on a Fed cut at the next meeting with $50 if the odds drop below 40%. Sell if they pass 70%.",
  "If the Spurs win at least 10 of their first 15 games and their title odds pass 25%, put $1,000 on them winning the NBA title. Sell if the odds drop below 15%.",
];

/** "Half the size" as an instruction the offline editor also understands. */
function halfSize(s: Strategy): string {
  const a = s.actions.find((x) => x.type === "open");
  if (!a || a.type !== "open") return "half the size";
  const v = +(a.size.value / 2).toPrecision(3);
  if (a.size.unit === "usd") return `use $${v}`;
  return `use ${v}% of the account`;
}

function Builder() {
  const params = useSearchParams();
  const [thesis, setThesis] = useState(params.get("thesis") ?? "");
  // Pictures that come with the idea: a marked-up chart, a screenshot of a call (two at most).
  const [images, setImages] = useState<IdeaImage[]>([]);
  const [imageError, setImageError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement | null>(null);
  const addImages = async (files: Blob[]) => {
    const pics = files.filter((f) => f.type.startsWith("image/"));
    if (!pics.length) return;
    setImageError(null);
    try {
      const made = await Promise.all(pics.slice(0, 2).map(toIdeaImage));
      setImages((cur) => [...cur, ...made].slice(-2));
    } catch (e) {
      setImageError((e as Error).message);
    }
  };
  const [status, setStatus] = useState<"idle" | "running" | "done" | "error">("idle");
  const [steps, setSteps] = useState<GenerateProgress[]>([]);
  const [result, setResult] = useState<GenerateResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<"rules" | "graph" | "json">("rules");
  const [json, setJson] = useState("");
  const [jsonMsg, setJsonMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const abort = useRef<AbortController | null>(null);
  const [history, setHistory] = useState<GenerateResult[]>([]);
  const [editing, setEditing] = useState(() => !!params.get("from"));
  // Opened from a practice run's "Run it live"
  const goingLive = editing && (params.get("from") ?? "").startsWith("run:") && params.get("mode") === "live";
  const [change, setChange] = useState("");
  const [changing, setChanging] = useState(false);
  const [changeNote, setChangeNote] = useState<string | null>(null);
  const [changeError, setChangeError] = useState<string | null>(null);

  const strategy: Strategy | null = result?.strategy ?? null;

  const requireAuth = useRequireAuth();
  const generate = async (t = thesis, pics = images) => {
    if (t.trim().length < 3 && !pics.length) return;
    abort.current?.abort();
    abort.current = new AbortController();
    setStatus("running");
    setSteps([]);
    setResult(null);
    setError(null);
    setSaved(null);
    setHistory([]);
    setChangeNote(null);
    setChangeError(null);
    try {
      const r = await api.generateStream(t.trim(), (p) => setSteps((s) => [...s, p]), abort.current.signal, pics);
      setResult(r);
      setJson(JSON.stringify(r.strategy, null, 2));
      setStatus("done");
    } catch (e) {
      if ((e as Error).name === "AbortError") return;
      setError((e as Error).message);
      setStatus("error");
    }
  };

  // The draft survives signing in (signing in with X leaves the page and comes back).
  useEffect(() => {
    if (status !== "done" || !result) return;
    try {
      sessionStorage.setItem("jinx:draft", JSON.stringify({ at: Date.now(), thesis, result }));
    } catch {
      /* private mode: nothing to keep */
    }
  }, [status, result, thesis]);

  useEffect(() => {
    const from = params.get("from");
    if (!from && !params.get("thesis")) {
      try {
        const kept = JSON.parse(sessionStorage.getItem("jinx:draft") ?? "null") as { at: number; thesis: string; result: GenerateResult } | null;
        if (kept && Date.now() - kept.at < 3_600_000 && sessionStorage.getItem("jinx:pending-start")) {
          setThesis(kept.thesis);
          setResult(kept.result);
          setJson(JSON.stringify(kept.result.strategy, null, 2));
          setStatus("done");
          return;
        }
      } catch {
        /* nothing kept */
      }
    }
    if (from) {
      (from.startsWith("run:")
        ? api.deployment(from.slice(4)).then((r) => r.deployment.strategy)
        : from.startsWith("draft:")
          ? api.draft(from.slice(6)).then((r) => r.strategy)
        : from.startsWith("result:")
          ? api.result(from.slice(7)).then((r) => r.strategy)
        : from.startsWith("shared:")
          ? api.leaderboard().then((d) => {
              const s = d.rows.find((r) => r.deploymentId === from.slice(7))?.strategy;
              if (!s) throw new Error("That strategy is no longer shared.");
              return s;
            })
          : api.strategy(from).then((e) => e.strategy))
        .then((st) => {
          setThesis(st.thesis);
          setResult({ strategy: st, warnings: [], rationale: "", source: "template", notes: [], graph: undefined as never });
          setJson(JSON.stringify(st, null, 2));
          setStatus("done");
        })
        .catch((e) => setError((e as Error).message));
      return;
    }
    // From the home page: the words, and any pictures it handed over.
    if (params.get("go") === "1") {
      const pics = params.get("images") === "1" ? takeIdeaImages() : [];
      if (pics.length) setImages(pics);
      if (params.get("thesis") || pics.length) generate(params.get("thesis") ?? "", pics);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const applyJson = async () => {
    try {
      const parsed = JSON.parse(json);
      const v = await api.validate(parsed);
      setResult((r) => (r ? { ...r, strategy: v.strategy, warnings: v.warnings, graph: v.graph } : r));
      setJsonMsg({ ok: true, text: `Valid. ${v.warnings.length} warning(s).` });
      setTab("rules");
    } catch (e) {
      setJsonMsg({ ok: false, text: e instanceof ApiError && e.issues?.length ? e.issues.map((i) => `${i.path}: ${i.message}`).join("\n") : (e as Error).message });
    }
  };

  const applyChange = async (text = change) => {
    if (!result || text.trim().length < 2) return;
    setChanging(true);
    setChangeError(null);
    try {
      const r = await api.refineStream(result.strategy, text.trim(), () => {});
      setHistory((h) => [...h, result]);
      setResult({ ...r, rationale: result.rationale });
      setJson(JSON.stringify(r.strategy, null, 2));
      setChangeNote(r.rationale || "Updated.");
      setChange("");
      setSaved(null);
    } catch (e) {
      setChangeError((e as Error).message);
    } finally {
      setChanging(false);
    }
  };
  const undo = () => {
    const prev = history.at(-1);
    if (!prev) return;
    setHistory((h) => h.slice(0, -1));
    setResult(prev);
    setJson(JSON.stringify(prev.strategy, null, 2));
    setChangeNote(null);
    setSaved(null);
  };

  // Publish: save it (private), then say how it shows on Strategies. It's public once that's done.
  const [draftEntry, setDraftEntry] = useState<LibraryEntry | null>(null);
  const save = async () => {
    if (!strategy || !requireAuth()) return;
    const entry = await api.saveStrategy(strategy);
    setDraftEntry(entry);
  };

  const running = status === "running";
  return (
    <>
      {/* From a practice run's "Run it live": the same strategy, now with real money. */}
      <PageHeader
        title={goingLive ? "Run it with real money" : editing ? "Edit strategy" : "New strategy"}
        sub={goingLive ? "The same strategy as your practice run. Choose the amount and start it below; the practice run keeps going until you stop it." : "Describe a trade in your own words. Jinx drafts the rules, and nothing runs until you say so."}
      />
      <div className="space-y-8 px-5 pb-16 pt-6 lg:px-10">
        {result && status === "done" ? (
          <div className="flex max-w-[860px] items-start justify-between gap-4 rounded-[14px] border border-line bg-card px-4 py-3.5">
            <div className="min-w-0">
              <p className="text-[12.5px] text-muted">Your idea</p>
              {images.length > 0 && (
                <div className="mt-2 flex gap-2">
                  {images.map((im, i) => (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img key={i} src={im.preview} alt="" className="h-20 w-auto max-w-[220px] rounded-[8px] border border-line object-cover" />
                  ))}
                </div>
              )}
              {(thesis || !images.length) && <p className="mt-0.5 text-[15.5px] leading-relaxed text-ink">{thesis || result.strategy.thesis}</p>}
            </div>
            <Btn
              variant="quiet"
              onClick={() => {
                setResult(null);
                setStatus("idle");
                setHistory([]);
                setChangeNote(null);
                setThesis("");
                setImages([]);
                setEditing(false);
                window.history.replaceState(null, "", "/new");
              }}
            >
              Start over
            </Btn>
          </div>
        ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            generate();
          }}
          onDragOver={(e) => {
            if (![...e.dataTransfer.items].some((i) => i.kind === "file")) return;
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            void addImages([...e.dataTransfer.files]);
          }}
          className={`relative max-w-[860px] rounded-[14px] border bg-card transition-colors focus-within:border-ink/40 ${dragging ? "border-ink/50 bg-paper-2" : "border-line-2"}`}
        >
          {dragging && <div className="pointer-events-none absolute inset-0 z-10 grid place-items-center rounded-[14px] text-[14px] text-ink-2">Drop the chart to read it</div>}
          <textarea
            value={thesis}
            onChange={(e) => setThesis(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) generate();
            }}
            onPaste={(e) => {
              const files = [...e.clipboardData.files].filter((f) => f.type.startsWith("image/"));
              if (!files.length) return;
              e.preventDefault();
              void addImages(files);
            }}
            rows={3}
            placeholder={images.length ? "Add what you want it to do, or leave it to the chart. e.g. Long with $200 at 5x." : "e.g. Long SOL 3x with $100 if it drops 8% in a day. 10% stop. Or paste a chart you marked up."}
            className="block min-h-[96px] w-full resize-none bg-transparent px-4 pt-4 text-[17px] leading-relaxed text-ink outline-none placeholder:text-faint"
            aria-label="Your trade idea"
          />
          {images.length > 0 && (
            <div className="flex flex-wrap gap-2 px-4 pb-1 pt-1">
              {images.map((im, i) => (
                <div key={i} className="group relative">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={im.preview} alt={`Picture ${i + 1}`} className="h-24 w-auto max-w-[260px] rounded-[10px] border border-line object-cover" />
                  <button
                    type="button"
                    onClick={() => setImages((cur) => cur.filter((_, j) => j !== i))}
                    aria-label="Remove picture"
                    className="absolute right-1.5 top-1.5 grid h-6 w-6 place-items-center rounded-full bg-ink/80 text-paper opacity-90 transition-opacity hover:opacity-100"
                  >
                    <IconX size={12} />
                  </button>
                </div>
              ))}
            </div>
          )}
          {imageError && <p className="px-4 pb-1 text-[13px] text-short">{imageError}</p>}
          <div className="flex items-center justify-between gap-3 px-3 pb-3">
            <input
              ref={fileInput}
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif"
              multiple
              hidden
              onChange={(e) => {
                void addImages([...(e.target.files ?? [])]);
                e.target.value = "";
              }}
            />
            <button
              type="button"
              onClick={() => fileInput.current?.click()}
              disabled={images.length >= 2}
              className="flex items-center gap-1.5 rounded-[8px] px-2 py-1.5 text-[13px] text-muted transition-colors hover:text-ink disabled:opacity-40"
            >
              <IconImage size={15} /> {images.length ? "Add another" : "Add a chart"}
            </button>
            <span className="hidden text-[12.5px] text-faint sm:inline">Paste or drop a screenshot · ⌘ + Enter</span>
            <Btn type="submit" disabled={running || (thesis.trim().length < 3 && !images.length)} className="ml-auto">
              {running ? (
                <>
                  <span className="spin-slow block h-3.5 w-3.5 rounded-full border-2 border-paper/30 border-t-paper" /> Drafting…
                </>
              ) : (
                <>
                  Draft strategy <IconSend size={14} />
                </>
              )}
            </Btn>
          </div>
        </form>
        )}

        {status === "idle" && (
          <div className="max-w-[860px]">
            <p className="text-[13px] text-muted">Or try one of these</p>
            <ul className="mt-2 divide-y divide-line border-y border-line">
              {SUGGESTIONS.map((s) => (
                <li key={s}>
                  <button
                    onClick={() => {
                      setThesis(s);
                      generate(s);
                    }}
                    className="flex w-full items-center justify-between gap-4 py-3 text-left text-[14.5px] text-ink-2 transition-colors hover:text-ink"
                  >
                    {s}
                    <span className="text-faint">→</span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}

        {(running || (status !== "idle" && steps.length > 0 && !result)) && (
          <ol className="max-w-[860px] space-y-2">
            {steps.map((s, i) => (
              <motion.li key={i} initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} className="flex items-center gap-2.5 text-[14px] text-ink-2">
                {i === steps.length - 1 && running ? (
                  <span className="spin-slow block h-3.5 w-3.5 rounded-full border-[1.5px] border-line-2 border-t-ink-2" />
                ) : (
                  <IconCheck size={14} strokeWidth={2.2} className={s.type === "invalid" ? "text-trigger" : "text-long"} />
                )}
                {s.message}
              </motion.li>
            ))}
            {running && steps.length === 0 && <li className="shimmer-text text-[14px]">Reading your idea…</li>}
          </ol>
        )}

        {error &&
          (/sign in/i.test(error) ? (
            // A visitor used up today's free drafts: signing in is the way on, not an error.
            <div className="flex max-w-[860px] flex-wrap items-center justify-between gap-3 rounded-[12px] border border-line bg-card px-4 py-3 text-[14px] text-ink-2">
              <span>{error}</span>
              <Btn onClick={() => requireAuth()}>Sign in</Btn>
            </div>
          ) : (
            <div className="max-w-[860px] rounded-[12px] bg-[var(--short-soft)] px-4 py-3 text-[14px] text-short">
              Couldn’t draft that: {error}
            </div>
          ))}

        {result && strategy && (
          <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} className="grid gap-8 xl:grid-cols-[minmax(0,1fr)_340px]">
            <div className="min-w-0 space-y-5">
              <div>
                <p className="text-[13px] text-muted">{goingLive && !history.length && !result.rationale ? "From your practice run" : editing && !history.length && !result.rationale ? "Editing a copy" : result.source === "claude" ? "Drafted by Claude" : "Drafted from a template"}</p>
                <h2 className="mt-1 text-[24px] font-semibold tracking-[-0.025em] text-ink">{strategy.name}</h2>
                {result.rationale && <p className="mt-2 max-w-3xl text-[15px] leading-relaxed text-ink-2">{result.rationale}</p>}
              </div>

              <div role="tablist" aria-label="View" className="flex gap-5 border-b border-line text-[14px]">
                {(
                  [
                    ["rules", "Rules"],
                    ["graph", "Diagram"],
                  ] as const
                ).map(([t, l]) => (
                  <button
                    key={t}
                    role="tab"
                    aria-selected={tab === t}
                    onClick={() => setTab(t)}
                    className={`-mb-px border-b-2 pb-2.5 transition-colors ${tab === t ? "border-ink font-medium text-ink" : "border-transparent text-muted hover:text-ink"}`}
                  >
                    {l}
                  </button>
                ))}
                <button
                  onClick={() => setTab(tab === "json" ? "rules" : "json")}
                  className={`-mb-px ml-auto border-b-2 pb-2.5 text-[13px] transition-colors ${tab === "json" ? "border-ink text-ink" : "border-transparent text-muted hover:text-ink"}`}
                >
                  {tab === "json" ? "Close JSON" : "View JSON"}
                </button>
              </div>

              {tab === "rules" ? (
                <StrategyRules strategy={strategy} />
              ) : tab === "graph" ? (
                <StrategyCanvas strategy={strategy} />
              ) : (
                <div>
                  <textarea
                    value={json}
                    onChange={(e) => setJson(e.target.value)}
                    spellCheck={false}
                    className="h-[520px] w-full rounded-[12px] border border-line bg-card p-4 font-mono text-[12.5px] leading-relaxed text-ink outline-none focus:border-ink/40"
                    aria-label="Strategy JSON"
                  />
                  <div className="mt-3 flex items-start gap-3">
                    <Btn onClick={applyJson} variant="ghost">
                      Check and apply
                    </Btn>
                    {jsonMsg && <pre className={`whitespace-pre-wrap pt-2 font-mono text-[12px] ${jsonMsg.ok ? "text-long" : "text-short"}`}>{jsonMsg.text}</pre>}
                  </div>
                </div>
              )}

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  applyChange();
                }}
                className="rounded-[12px] border border-line bg-card p-4"
              >
                <label htmlFor="change" className="text-[14px] font-medium text-ink">
                  Change something
                </label>
                <div className="mt-2 flex items-center gap-2">
                  <input
                    id="change"
                    value={change}
                    onChange={(e) => setChange(e.target.value)}
                    disabled={changing}
                    placeholder="e.g. tighter stop, or exit if BTC drops 5%"
                    className="h-10 min-w-0 flex-1 rounded-[10px] border border-line-2 bg-card px-3 text-[14.5px] text-ink outline-none placeholder:text-faint focus:border-ink/40 disabled:opacity-60"
                  />
                  <Btn type="submit" disabled={changing || change.trim().length < 2} className="h-10">
                    {changing ? "Updating…" : "Update"}
                  </Btn>
                </div>
                <div className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[13px]">
                  {["Tighter stop", "Take profit at 20%", "Half the size"].map((q) => (
                    <button
                      key={q}
                      type="button"
                      disabled={changing}
                      onClick={() => applyChange(q === "Half the size" ? halfSize(result.strategy) : q.toLowerCase())}
                      className="text-muted underline decoration-line-2 underline-offset-4 hover:text-ink hover:decoration-ink"
                    >
                      {q}
                    </button>
                  ))}
                  {history.length > 0 && (
                    <button type="button" onClick={undo} disabled={changing} className="ml-auto text-ink-2 hover:text-ink">
                      Undo
                    </button>
                  )}
                </div>
                {changeNote && !changeError && <p className="mt-3 text-[13.5px] text-long">{changeNote}</p>}
                {changeError && <p className="mt-3 text-[13.5px] text-short">{changeError}</p>}
              </form>

              <BacktestPanel strategy={strategy} />
            </div>

            <div className="space-y-4">
              <DeployPanel strategy={strategy} source={params.get("from") ?? undefined} initialMode={params.get("mode") === "live" ? "live" : params.get("mode") === "practice" ? "practice" : undefined} />
              <Card className="p-5">
                <div className="text-[15px] font-semibold tracking-[-0.015em] text-ink">Publish it</div>
                <p className="mt-1 text-[13.5px] leading-relaxed text-muted">Others can run it as it is or make it their own. Your wallet and amounts stay private.</p>
                {draftEntry && <PublishDialog entry={draftEntry} handle={null} open={Boolean(draftEntry)} onClose={() => setDraftEntry(null)} onDone={(e) => setSaved(e.id)} />}
                {saved ? (
                  <div className="mt-3 space-y-2">
                    <Link href={`/strategy?id=${encodeURIComponent(saved)}`} className="inline-flex items-center gap-1.5 text-[14px] font-medium text-long">
                      <IconCheck size={14} /> Published. View it →
                    </Link>
                    <Btn
                      variant="ghost"
                      className="w-full"
                      href={`https://x.com/intent/post?text=${encodeURIComponent(`${strategy.name}, a strategy on Jinx`)}&url=${encodeURIComponent(`${brand.url}/s/${saved}`)}`}
                    >
                      Post it on X
                    </Btn>
                  </div>
                ) : (
                  <Btn onClick={save} variant="ghost" className="mt-3 w-full">
                    Publish
                  </Btn>
                )}
              </Card>
              <Card className="p-5">
                <div className="text-[15px] font-semibold tracking-[-0.015em] text-ink">Limits</div>
                <dl className="mt-3 space-y-2 text-[13.5px]">
                  {limitRows(strategy).map(([k, v]) => (
                    <div key={k} className="flex justify-between gap-4">
                      <dt className="text-muted">{k}</dt>
                      <dd className="tnum text-ink">{v}</dd>
                    </div>
                  ))}
                </dl>
              </Card>
            </div>
          </motion.div>
        )}
      </div>
    </>
  );
}

/** Only the limits that actually apply to this strategy. */
function limitRows(s: Strategy): [string, string][] {
  const opens = s.actions.filter((a) => a.type === "open");
  const scaled = opens.some((a) => a.type === "open" && a.size.unit === "pct_equity");
  const rows: [string, string][] = [];
  // Percentage caps only bind sizes that scale with the budget; a stated amount is used as given.
  if (scaled) {
    rows.push(["Largest single position", `${s.risk.maxPositionPct}%`], ["Most put in at once", `${s.risk.maxTotalExposurePct}% of the budget`]);
  }
  if (opens.some((a) => a.type === "open" && a.instrument.kind === "perp")) rows.push(["Max leverage", `${s.risk.maxLeverage}×`]);
  if (opens.some((a) => a.type === "open" && a.instrument.kind === "outcome")) rows.push(["Must be able to sell back within", `${s.risk.maxExitLossPct ?? 10}%`]);
  rows.push(["Stop for the day after losing", `${s.risk.maxDailyLossPct}%`]);
  if (s.risk.requireStopLoss) rows.push(["Stop required on every trade", "Yes"]);
  return rows;
}

export default function NewStrategyPage() {
  return (
    <Suspense>
      <Builder />
    </Suspense>
  );
}
