import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { EngineEvent, Fill, FillReason } from "@jinx/engine";
import type { Instrument, Strategy } from "@jinx/strategy";
import type { CandleInterval, HistoryProvider } from "@jinx/venues";
import { filmImages, type ResultCard } from "./share.ts";
import { SITE_DOMAIN } from "./brand.ts";

/**
 * Trade films: one closed trade told as a 13-second square video, in the result cards' look (see
 * assets/film/film.html). A film is made on request from the run's own fills and events: the rule or
 * post that opened the trade, the price on the way, the exit and the result after fees, printed on
 * the Print card's slip. Films render one at a time in headless Chrome and are kept on disk.
 */

const ASSETS = join(dirname(fileURLToPath(import.meta.url)), "../../assets/film");
const FPS = 30;

/** A trade that opened and fully closed, read from a run's fills. */
export interface ClosedTrade {
  positionId: string;
  instrumentKey: string;
  side: "long" | "short";
  entry: number;
  exit: number;
  entryAt: number;
  exitAt: number;
  /** What it made after fees (the closing fills' realized P&L). */
  netUsd: number;
  feesUsd: number;
  leverage: number;
  /** What went in (margin). */
  marginUsd: number;
  reason: FillReason;
  actionId: string;
  triggerId: string;
  /** The instrument as it was opened, when the entry event recorded it. */
  instrument?: Instrument;
}

const avg = (fs: Fill[]) => fs.reduce((n, f) => n + f.qty * f.price, 0) / Math.max(1e-12, fs.reduce((n, f) => n + f.qty, 0));

/** Every fully closed trade in a run, newest first. Positions still partly open aren't films yet. */
export function closedTrades(fills: Fill[], events: EngineEvent[]): ClosedTrade[] {
  const byPos = new Map<string, Fill[]>();
  for (const f of fills) (byPos.get(f.positionId) ?? byPos.set(f.positionId, []).get(f.positionId)!).push(f);
  const entryEvents = new Map<string, Record<string, unknown>>();
  for (const e of events) {
    const f = (e.data as { fill?: Fill } | undefined)?.fill;
    if (e.type === "fill" && f?.reason === "entry") entryEvents.set(f.id, { ...e.data, message: e.message });
  }
  const out: ClosedTrade[] = [];
  for (const [positionId, fs] of byPos) {
    const ins = fs.filter((f) => f.reason === "entry"), outs = fs.filter((f) => f.reason !== "entry");
    if (!ins.length || !outs.length) continue;
    const inQty = ins.reduce((n, f) => n + f.qty, 0), outQty = outs.reduce((n, f) => n + f.qty, 0);
    if (outQty < inQty * 0.999) continue;
    const first = ins[0]!, ev = entryEvents.get(first.id);
    const entry = avg(ins), notional = ins.reduce((n, f) => n + f.qty * f.price, 0);
    // The leverage the entry event recorded; older runs only said it in the message ("(10×)").
    const lev = Number(ev?.leverage) || Number(/\((\d+(?:\.\d+)?)×\)/.exec(String(ev?.message ?? ""))?.[1]) || 1;
    const margin = Number(ev?.marginUsd) || notional / lev;
    const [, actionId = "", triggerId = ""] = (first.intentKey ?? "").split(":");
    out.push({
      positionId,
      instrumentKey: first.instrumentKey,
      side: first.side === "buy" ? "long" : "short",
      entry,
      exit: avg(outs),
      entryAt: first.ts,
      exitAt: Math.max(...outs.map((f) => f.ts)),
      netUsd: outs.reduce((n, f) => n + (f.realizedPnlUsd ?? 0), 0),
      feesUsd: fs.reduce((n, f) => n + (f.feeUsd ?? 0), 0),
      leverage: lev,
      marginUsd: margin,
      reason: outs.at(-1)!.reason,
      actionId,
      triggerId,
      ...(ev?.instrument ? { instrument: ev.instrument as Instrument } : {}),
    });
  }
  return out.sort((a, b) => b.exitAt - a.exitAt);
}

const REASON: Partial<Record<FillReason, [string, string]>> = {
  take_profit: ["Take profit", "Closed at the take profit"],
  stop_loss: ["Stopped out", "Closed at the stop"],
  trailing_stop: ["Trailing stop", "Closed at the trailing stop"],
  time_exit: ["Time's up", "Closed when its time ran out"],
  close_action: ["Closed by the rule", "Closed by the strategy's rule"],
  kill: ["Closed by hand", "Closed by hand"],
  manual: ["Closed by hand", "Closed by hand"],
  liquidation: ["Liquidated", "Liquidated"],
  outside: ["Sold outside Jinx", "Sold outside Jinx"],
  token_health: ["Token turned", "Sold when the token's health turned"],
};

export interface FilmData {
  practice: boolean;
  name: string;
  thesis: string;
  lockup: string | null;
  coin: string | null;
  trigger: { at: number; text: string; kind: "rule" | "post" };
  order: string;
  trade: { side: "long" | "short"; label: string; leverage: number; venue: string; entry: number; exit: number; entryAt: number; exitAt: number; odds: boolean; reason: string };
  path: number[];
  result: { pct: number; slip: string; closedLabel: string; note: string; rows: [string, string][] };
}

const INTERVALS: [CandleInterval, number][] = [["1m", 60e3], ["5m", 300e3], ["15m", 900e3], ["30m", 1800e3], ["1h", 3600e3], ["4h", 14400e3], ["1d", 86400e3]];

/** The price from entry to exit, about 150 points, starting and ending exactly at the fills. */
export async function pricePath(history: HistoryProvider | undefined, i: Instrument, t: Pick<ClosedTrade, "entry" | "exit" | "entryAt" | "exitAt">): Promise<number[]> {
  const straight = () => Array.from({ length: 31 }, (_, k) => t.entry + ((t.exit - t.entry) * k) / 30);
  if (!history || history.unsupportedReason(i)) return straight();
  const span = Math.max(60e3, t.exitAt - t.entryAt);
  const [iv, ms] = INTERVALS.find(([, m]) => span / m <= 240) ?? INTERVALS.at(-1)!;
  try {
    const s = await history.candles(i, iv, t.entryAt - ms, t.exitAt + ms);
    const closes = s.candles.filter((c) => c.t + ms > t.entryAt && c.t <= t.exitAt).map((c) => c.c).filter((v) => Number.isFinite(v) && v > 0);
    if (closes.length < 3) return straight();
    const n = Math.min(150, closes.length);
    const pts = Array.from({ length: n }, (_, k) => closes[Math.round((k * (closes.length - 1)) / (n - 1))]!);
    return [t.entry, ...pts.slice(1, -1), t.exit];
  } catch {
    return straight();
  }
}

const usd = (v: number) => `${v < 0 ? "−" : ""}$${Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const priceFmt = (v: number, odds: boolean) => {
  if (odds) return `${Math.round(v * 100)}¢`;
  const a = Math.abs(v);
  return `$${a >= 1000 ? v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : a >= 1 ? v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 }) : v.toPrecision(4)}`;
};
const hhmm = (ms: number) => new Date(ms).toISOString().slice(11, 16);
const held = (ms: number) => {
  const m = Math.max(1, Math.round(ms / 60_000)), h = Math.floor(m / 60), d = Math.floor(h / 24);
  return d >= 1 ? `${d}d ${h % 24}h` : h >= 1 ? `${h}h ${m % 60}m` : `${m}m`;
};
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const oneLine = (s: string, n: number) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** Everything the film shows, from the run and the trade. */
export async function filmData(o: {
  trade: ClosedTrade;
  instrument: Instrument;
  strategy: Strategy;
  practice: boolean;
  events: EngineEvent[];
  showAmounts: boolean;
  /** The app's own sentences for the rules, by trigger id ("When BTC drops 5% in an hour"). */
  rules?: Record<string, string>;
  logos: string[];
  history?: HistoryProvider;
  /** The market's name as people say it (the catalog's label), when it isn't the symbol. */
  marketName?: string | null;
}): Promise<FilmData> {
  const { trade: t, instrument: i, strategy: s } = o;
  const odds = i.kind === "outcome";
  const label = i.kind === "outcome" ? oneLine(`${i.outcome.toUpperCase()} · ${(i.question ?? o.marketName ?? "").replace(/\?$/, "")}`, 40) : ("symbol" in i && i.symbol ? i.symbol.replace(/\/.*$/, "") : (o.marketName ?? t.instrumentKey.split(":").pop() ?? "")).slice(0, 24);
  // Older strategies' markets (tokens, other venues) show as Jinx's own.
  const venue = i.kind === "perp" && i.venue === "phoenix" ? "Phoenix" : i.kind === "outcome" && i.venue === "jupiter" ? "Jupiter" : i.kind === "outcome" && i.venue === "polymarket" ? "Polymarket" : "Jinx";
  // Why it opened: the post it backed, or the rule in the app's words.
  let trigger: FilmData["trigger"] = { at: t.entryAt, text: o.rules?.[t.triggerId] ?? "", kind: "rule" };
  // Copied trades carry the copy's own key ("view", "call", "copy", "listing") where a rule's id would be.
  if (["copy", "view", "call", "listing", "callout", "screen"].includes(t.triggerId)) {
    const fired = o.events.filter((e) => e.type === "trigger_fired" && (e.data as { copy?: string } | undefined)?.copy === t.actionId && e.ts <= t.entryAt + 5_000).at(-1);
    if (fired) trigger = { at: fired.ts, text: fired.message, kind: "post" };
    else {
      const a = s.actions.find((x) => x.id === t.actionId);
      trigger.text = a?.label ? cap(a.label) : "A copied trade";
    }
  }
  if (!trigger.text) {
    const tr = s.triggers.find((x) => x.id === t.triggerId);
    // "Do it now" orders are written as price > 0; their own label otherwise ("Longs flushed").
    const now = tr && JSON.stringify(tr.when).match(/"op":"gt","left":\{"ref":"[a-z0-9_]+\.price"\},"right":\{"value":0\}/) && !/"op":"(and|or)"/.test(JSON.stringify(tr.when));
    trigger.text = now ? "Right away, as you asked" : tr?.label ? cap(tr.label) : "Your rule was met";
  }
  trigger.text = oneLine(trigger.text, 160);
  const lev = t.leverage > 1 ? ` ${t.leverage}×` : "";
  const order = `${cap(t.side)} ${label}${lev}${o.showAmounts ? ` · ${usd(t.marginUsd)}` : ""}`;
  const pct = t.marginUsd > 0 ? (t.netUsd / t.marginUsd) * 100 : 0;
  const card: ResultCard = {
    id: "film", deploymentId: "", createdAt: Date.now(), practice: o.practice, name: s.name, thesis: s.thesis, markets: [label], returnPct: pct,
    curve: [], since: t.entryAt, trades: 1, strategy: s, leverage: t.leverage,
    amounts: o.showAmounts ? { investedUsd: t.marginUsd, pnlUsd: t.netUsd } : null,
    trade: { side: t.side, symbol: i.kind === "outcome" ? i.outcome.toUpperCase().slice(0, 12) : label, leverage: t.leverage, entry: t.entry, exit: t.exit, open: false, heldMs: t.exitAt - t.entryAt, ...(odds ? { market: i.question ?? o.marketName ?? "a prediction market", odds: true } : {}) },
    logos: o.logos,
  };
  const [pics, path] = await Promise.all([filmImages(card), pricePath(o.history, i, t)]);
  const [reasonShort, reasonLong] = REASON[t.reason] ?? ["Closed", "Closed"];
  const rows: [string, string][] = [
    [t.side === "long" ? "Bought" : "Sold short", `${priceFmt(t.entry, odds)} · ${hhmm(t.entryAt)} UTC`],
    [t.side === "long" ? "Sold" : "Bought back", `${priceFmt(t.exit, odds)} · ${hhmm(t.exitAt)} UTC`],
    ["Held", held(t.exitAt - t.entryAt)],
    ...(o.showAmounts ? ([["Fees", usd(t.feesUsd)]] as [string, string][]) : []),
  ];
  return {
    practice: o.practice,
    name: s.name,
    thesis: s.thesis,
    lockup: pics.lockup,
    coin: pics.coin,
    trigger,
    order,
    trade: { side: t.side, label, leverage: t.leverage, venue, entry: t.entry, exit: t.exit, entryAt: t.entryAt, exitAt: t.exitAt, odds, reason: reasonShort },
    path,
    result: {
      pct,
      slip: pics.slip,
      closedLabel: reasonLong,
      note: `The return on what went in, after fees.${o.practice ? " A practice run: pretend money, real prices." : ""}`,
      rows,
    },
  };
}

/* ---------------- rendering ---------------- */

type Status = "queued" | "rendering" | "done" | "failed";

export class FilmService {
  private readonly o: { dir: string; chromePath?: string; ffmpegPath?: string; log?: (m: string) => void };
  private readonly jobs = new Map<string, { status: Status; error?: string }>();
  private chain: Promise<void> = Promise.resolve();

  constructor(o: { dir: string; chromePath?: string; ffmpegPath?: string; log?: (m: string) => void }) {
    this.o = o;
    mkdirSync(o.dir, { recursive: true });
  }

  file(id: string): string | null {
    if (!/^[a-f0-9]{12}$/.test(id)) return null;
    const f = join(this.o.dir, `${id}.mp4`);
    return existsSync(f) ? f : null;
  }

  status(id: string): { status: Status; error?: string } | null {
    const j = this.jobs.get(id);
    if (j) return j;
    return this.file(id) ? { status: "done" } : null;
  }

  /** Queue a film; films render one at a time. Returns its id. */
  enqueue(data: FilmData): string {
    const id = randomBytes(6).toString("hex");
    this.jobs.set(id, { status: "queued" });
    this.chain = this.chain.then(async () => {
      this.jobs.set(id, { status: "rendering" });
      const started = Date.now();
      try {
        await this.render(data, join(this.o.dir, `${id}.mp4`));
        this.jobs.set(id, { status: "done" });
        this.o.log?.(`film ${id}: rendered in ${((Date.now() - started) / 1000).toFixed(0)}s`);
      } catch (e) {
        this.jobs.set(id, { status: "failed", error: (e as Error).message.slice(0, 200) });
        this.o.log?.(`film ${id}: failed: ${(e as Error).message.slice(0, 300)}`);
      }
      this.prune();
    });
    return id;
  }

  /** Keep the newest 500 films. */
  private prune() {
    try {
      const files = readdirSync(this.o.dir).filter((f) => f.endsWith(".mp4")).map((f) => ({ f, t: statSync(join(this.o.dir, f)).mtimeMs })).sort((a, b) => b.t - a.t);
      for (const { f } of files.slice(500)) unlinkSync(join(this.o.dir, f));
    } catch {
      // best effort
    }
  }

  private chrome(): string {
    if (this.o.chromePath) return this.o.chromePath;
    if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
    return process.platform === "darwin" ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "/usr/bin/chromium";
  }

  private ffmpeg(): string {
    if (this.o.ffmpegPath) return this.o.ffmpegPath;
    if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
    try {
      return (createRequire(import.meta.url)("@ffmpeg-installer/ffmpeg") as { path: string }).path;
    } catch {
      return "ffmpeg";
    }
  }

  /** Render the film page frame by frame into ffmpeg, with the music and the sounds on its beats. */
  async render(data: FilmData, out: string): Promise<void> {
    const { default: puppeteer } = await import("puppeteer-core");
    const browser = await puppeteer.launch({
      executablePath: this.chrome(),
      headless: true,
      args: ["--no-sandbox", "--disable-dev-shm-usage", "--hide-scrollbars", "--allow-file-access-from-files", "--force-color-profile=srgb", "--disable-gpu"],
    });
    const tmp = `${out}.${process.pid}.tmp.mp4`;
    try {
      const page = await browser.newPage();
      await page.setViewport({ width: 1080, height: 1080, deviceScaleFactor: 1 });
      await page.goto(pathToFileURL(join(ASSETS, "film.html")).href, { waitUntil: "load" });
      await page.evaluate(() => (globalThis as unknown as { ready: Promise<unknown> }).ready);
      await page.evaluate(async (d) => {
        const g = globalThis as unknown as { setFilm: (x: unknown) => void; document: { images: Iterable<{ src: string; decode: () => Promise<void> }> } };
        g.setFilm(d);
        await Promise.all([...g.document.images].filter((im) => im.src).map((im) => im.decode().catch(() => null)));
      }, { ...data, site: SITE_DOMAIN } as never);
      const { duration, T, bar } = await page.evaluate(() => {
        const w = globalThis as unknown as { DURATION: number; T: Record<string, number>; BAR: number };
        return { duration: w.DURATION, T: w.T, bar: w.BAR };
      });
      const won = data.result.pct >= 0;
      const sfx: [string, number, number, number | null][] = [
        ["whoosh1", 0.05, -32, null],
        ["whoosh4", T.s2! - 0.05, -34, null],
        ["riser", T.s2!, -33, T.s3! - T.s2!],
        ["thread", T.s2! + 0.6, -31, null],
        ["boom", T.s3!, -26, 2.6],
        ["click", T.s3! + 0.02, -31, null],
        [won ? "chime" : "tick", T.exit!, won ? -28 : -27, null],
        ...(won ? ([["shimmer", T.exit! + 0.03, -31, 1.8]] as [string, number, number, number | null][]) : []),
        ["whoosh5", T.s4! - 0.05, -33, null],
        ...Array.from({ length: 5 }, (_, k) => ["tick", T.s4! + 0.1 + k * 0.16, -33, null] as [string, number, number, number | null]),
        ["thread", T.s5! + 0.02, -28, null],
        ["boom", T.s5! + 0.6, -27, 2.4],
        ["shimmer", T.s5! + 0.65, -32, 2.0],
      ];
      void bar;
      // Sound files are not in the repository (licensed for videos, not for redistribution). Put
      // music.mp3 and the effects named above in assets/film/audio for sound; without them the film is silent.
      const audio = join(ASSETS, "audio");
      const sound = [join(audio, "music.mp3"), ...sfx.map(([n]) => join(audio, `${n}.mp3`))].every((f) => existsSync(f));
      const inputs = sound ? ["-i", join(audio, "music.mp3"), ...sfx.flatMap(([n]) => ["-i", join(audio, `${n}.mp3`)])] : [];
      const parts = [`[1:a]atrim=0:${duration},asetpts=PTS-STARTPTS,afade=t=in:st=0:d=0.3,afade=t=out:st=${duration - 1.6}:d=1.6[music]`];
      sfx.forEach(([, t, db, trim], k) => {
        const delay = Math.round(t * 1000);
        const tr = trim ? `atrim=0:${trim},afade=t=out:st=${Math.max(0, trim - 0.4)}:d=0.4,` : "";
        parts.push(`[${2 + k}:a]${tr}aformat=channel_layouts=stereo,volume=${db}dB,adelay=${delay}|${delay}[s${k}]`);
      });
      parts.push(`${sfx.map((_, k) => `[s${k}]`).join("")}amix=inputs=${sfx.length}:normalize=0:dropout_transition=0,highpass=f=60,lowpass=f=12000[fx]`);
      parts.push("[music][fx]amix=inputs=2:normalize=0:dropout_transition=0,loudnorm=I=-14:TP=-1.5:LRA=11[a]");
      const ff = spawn(this.ffmpeg(), [
        "-y", "-loglevel", "error", "-f", "image2pipe", "-framerate", String(FPS), "-c:v", "mjpeg", "-i", "-", ...inputs,
        ...(sound ? ["-filter_complex", parts.join(";"), "-map", "0:v", "-map", "[a]"] : ["-map", "0:v"]),
        "-c:v", "libx264", "-preset", "medium", "-crf", "21", "-maxrate", "6M", "-bufsize", "12M", "-pix_fmt", "yuv420p", ...(sound ? ["-c:a", "aac", "-b:a", "192k", "-ar", "48000"] : []), "-movflags", "+faststart", "-shortest", tmp,
      ], { stdio: ["pipe", "ignore", "pipe"] });
      let err = "";
      ff.stderr.on("data", (b: Buffer) => (err = (err + b.toString()).slice(-2000)));
      const done = new Promise<number>((r) => ff.on("close", (code) => r(code ?? 1)));
      const frames = Math.round(duration * FPS);
      for (let f = 0; f < frames; f++) {
        await page.evaluate((x) => (globalThis as unknown as { renderAt: (t: number) => Promise<void> }).renderAt(x), f / FPS);
        const buf = await page.screenshot({ type: "jpeg", quality: 92, clip: { x: 0, y: 0, width: 1080, height: 1080 }, optimizeForSpeed: true });
        if (!ff.stdin.write(buf)) await new Promise((r) => ff.stdin.once("drain", r));
      }
      ff.stdin.end();
      const code = await done;
      if (code !== 0 || !existsSync(tmp)) throw new Error(`ffmpeg exited ${code}: ${err.trim().slice(-300)}`);
      renameSync(tmp, out);
    } finally {
      await browser.close().catch(() => {});
      try {
        if (existsSync(tmp)) unlinkSync(tmp);
      } catch {
        // gone already
      }
    }
  }
}
