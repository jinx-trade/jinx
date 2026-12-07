import type { ReactNode } from "react";
import { mulberry32 } from "@/lib/rng";
import { InlineAsset } from "../ui/AssetIcon";
import { Section } from "./Section";

/**
 * How it works, as one ledger across the page: four columns, one strategy, and under each step
 * the piece of the product it produces. Static on purpose; the hero is where things move.
 */

const STEPS: { verb: string; body: string; piece: ReactNode }[] = [
  {
    verb: "Write",
    body: "Type the trade: what, when, how much, and when to get out.",
    piece: <WritePiece />,
  },
  {
    verb: "Read",
    body: "Jinx splits it into rules. Change one by saying what you want instead.",
    piece: <ReadPiece />,
  },
  {
    verb: "Test",
    body: "Replay a perps rule on the last 90 days of Phoenix prices, fees included.",
    piece: <TestPiece />,
  },
  {
    verb: "Run",
    body: "Start it with real or pretend money. Jinx logs each move and the reason.",
    piece: <RunPiece />,
  },
];

export function Method() {
  return (
    <Section id="method" title="From a sentence to a filled order" lead="Nothing trades until you have read the rules and pressed start. You can stop a strategy at any point and it closes what it holds.">
      <ol className="grid border-l border-t border-line sm:grid-cols-2 lg:grid-cols-4">
        {STEPS.map((s, i) => (
          <li key={s.verb} className="flex flex-col border-b border-r border-line">
            <div className="px-5 pb-6 pt-5">
              <p className="flex items-baseline justify-between">
                <span className="wide text-[22px] font-medium text-ink">{s.verb}</span>
                <span className="folio">Step {i + 1} of 4</span>
              </p>
              <p className="mt-3 min-h-[3.1em] text-[15px] leading-[1.55] text-ink-2">{s.body}</p>
            </div>
            <div className="flex-1 border-t border-line bg-card px-5 py-5">{s.piece}</div>
          </li>
        ))}
      </ol>
    </Section>
  );
}

function WritePiece() {
  return (
    <p className="min-h-[9.5rem] text-[17px] leading-[1.45] tracking-[-0.01em] text-ink">
      Short <InlineAsset symbol="SOL" />SOL 2&times; with $300 if it falls 6% in a day and funding turns positive. Stop at 3%.
      <span className="ml-[2px] inline-block h-[1em] w-[1.5px] translate-y-[3px] bg-rubric" aria-hidden />
    </p>
  );
}

function ReadPiece() {
  const rows: [string, ReactNode][] = [
    ["When", "SOL down 6% in 24 hours"],
    ["When", "Funding above 0% an hour"],
    [
      "Then",
      <>
        Short <InlineAsset symbol="SOL" />SOL 2×, $300
      </>,
    ],
    [
      "Exit",
      <>
        <span className="text-faint line-through decoration-ink/40">Stop at 3%</span> <span className="text-rubric">Stop at 2%</span>
      </>,
    ],
  ];
  return (
    <div className="min-h-[9.5rem]">
      <ul className="text-[13.5px]">
        {rows.map(([k, v], i) => (
          <li key={i} className="grid grid-cols-[2.8rem_minmax(0,1fr)] items-baseline border-b border-line py-[6px] last:border-b-0">
            <span className="folio">{k}</span>
            <span className="text-ink">{v}</span>
          </li>
        ))}
      </ul>
      <p className="mt-2 text-[12.5px] text-muted">You said &ldquo;make the stop 2%&rdquo;.</p>
    </div>
  );
}

function replay() {
  const r = mulberry32(23);
  const pts = [100];
  const trades = [18, 31, 47, 58, 70, 84];
  const outcome = [3.1, 2.4, -2.0, 2.4, 1.6, -2.0];
  for (let i = 1; i < 96; i++) {
    const k = trades.indexOf(i);
    pts.push(pts[i - 1]! * (1 + (k >= 0 ? outcome[k]! / 100 : ((r() - 0.5) * 0.08) / 100)));
  }
  const ret = (pts[pts.length - 1]! / pts[0]! - 1) * 100;
  return { pts, ret, trades: trades.length, won: outcome.filter((o) => o > 0).length };
}

function TestPiece() {
  const { pts, ret, trades, won } = replay();
  const W = 240;
  const H = 72;
  const lo = Math.min(...pts) - 0.5;
  const hi = Math.max(...pts) + 0.5;
  const d = pts.map((v, i) => `${i ? "L" : "M"}${((i / (pts.length - 1)) * W).toFixed(1)} ${(H - ((v - lo) / (hi - lo)) * H).toFixed(1)}`).join(" ");
  const base = H - ((100 - lo) / (hi - lo)) * H;
  return (
    <div className="min-h-[9.5rem]">
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="h-[72px] w-full overflow-visible" aria-hidden>
        <line x1="0" x2={W} y1={base} y2={base} stroke="var(--line-2)" strokeDasharray="3 3" vectorEffect="non-scaling-stroke" />
        <path d={d} fill="none" stroke="var(--ink)" strokeWidth="1.25" vectorEffect="non-scaling-stroke" />
      </svg>
      <dl className="mt-3 grid grid-cols-3 text-[13px]">
        <div>
          <dt className="folio">Trades</dt>
          <dd className="mt-0.5 text-ink">{trades}</dd>
        </div>
        <div>
          <dt className="folio">Won</dt>
          <dd className="mt-0.5 text-ink">
            {won} of {trades}
          </dd>
        </div>
        <div>
          <dt className="folio">Return</dt>
          <dd className="mt-0.5 text-ink">+{ret.toFixed(1)}%</dd>
        </div>
      </dl>
      <p className="mt-2 text-[12px] text-faint">Illustration, not a result.</p>
    </div>
  );
}

function RunPiece() {
  const lines: [string, ReactNode, boolean?][] = [
    ["13:42", "SOL down 6.3%. Funding still negative, so no trade."],
    ["15:18", "Funding turned positive. Both rules hold."],
    [
      "15:18",
      <>
        Short <InlineAsset symbol="SOL" />SOL 2× filled on Phoenix. Stop at 2%.
      </>,
      true,
    ],
  ];
  return (
    <ol className="min-h-[9.5rem] text-[13px] leading-[1.5]">
      {lines.map(([t, x, hot], i) => (
        <li key={i} className="grid grid-cols-[2.8rem_minmax(0,1fr)] border-b border-line py-[6px] last:border-b-0">
          <span className="text-faint">{t}</span>
          <span className={hot ? "font-medium text-rubric" : "text-ink-2"}>{x}</span>
        </li>
      ))}
    </ol>
  );
}
