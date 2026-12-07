"use client";
import type { Strategy } from "@jinx/strategy";
import { describeStrategy } from "@/lib/strategy-view";
import { AssetIcon } from "@/components/ui/AssetIcon";
import { api } from "@/lib/api";
import { useApi } from "@/lib/use-api";

const TONE = { long: "var(--long)", short: "var(--short)", exit: "var(--exit)", alert: "var(--signal)" } as const;

/** A strategy read aloud: what it watches and, rule by rule, when it acts. */
export function StrategyRules({ strategy }: { strategy: Strategy; /** Accepted for older callers; the run page says which rules hold. */ met?: Record<string, boolean> }) {
  const { watchKinds, rules } = describeStrategy(strategy);
  // Some feeds (X, news, model forecasts) run on sample data until a provider is connected: say so.
  const health = useApi(() => api.health(), []);
  const simulated = (kind: string) => health.data?.signals?.[kind] === "simulated";
  return (
    <div className="divide-y divide-line rounded-[12px] border border-line bg-card">
      <div className="grid gap-2 px-5 py-4 sm:grid-cols-[88px_1fr]">
        <span className="text-[13px] text-muted">Watches</span>
        <span className="text-[14.5px] leading-relaxed text-ink">
          {watchKinds.map((w, i) => (
            <span key={w.label}>
              {i > 0 && ", "}
              {w.label}
              {simulated(w.kind) && (
                <span
                  className="ml-1.5 rounded-[5px] bg-paper-2 px-1.5 py-px align-[1px] text-[11.5px] text-muted"
                  title="This data is simulated for now. It works for alerts, but real trades can’t use it yet."
                >
                  sample data
                </span>
              )}
            </span>
          ))}
        </span>
      </div>
      {rules.map((r, i) => (
        <div key={r.id} className="grid gap-2 px-5 py-4 sm:grid-cols-[88px_1fr]">
          <span className="text-[13px] text-muted">Rule {i + 1}</span>
          <div className="min-w-0 space-y-2.5">
            {r.when.length > 2 ? (
              <div className="text-[14.5px] leading-relaxed text-ink">
                <p className="text-muted">
                  When {r.match === "any" ? "any of these is" : "all of these are"} true{r.hold ? ` ${r.hold}` : ""}:
                </p>
                <ul className="mt-1 space-y-0.5">
                  {r.when.map((w, j) => (
                    <li key={j} className="flex gap-2">
                      <span className="text-faint">·</span>
                      {w}
                    </li>
                  ))}
                </ul>
              </div>
            ) : (
              <p className="text-[14.5px] leading-relaxed text-ink">
                {!(r.when.length === 1 && r.when[0] === "Right away") && <span className="text-muted">When </span>}
                {r.when.map((w, j) => (
                  <span key={j}>
                    {j > 0 && <span className="text-muted"> {r.match === "any" ? "or" : "and"} </span>}
                    <span>{w}</span>
                  </span>
                ))}
                {r.hold && <span className="text-muted"> {r.hold}</span>}
              </p>
            )}
            <ul className="space-y-1.5">
              {r.then.map((t) => (
                <li key={t.text} className="flex gap-2.5 text-[14.5px] leading-relaxed text-ink">
                  {t.icon ? (
                    <span className="mt-[2px] shrink-0">
                      <AssetIcon {...t.icon} size={20} />
                    </span>
                  ) : (
                    <span className="mt-[9px] h-[2px] w-3 shrink-0 rounded" style={{ background: TONE[t.tone] }} />
                  )}
                  <span>{t.text}</span>
                </li>
              ))}
              {r.then.length === 0 && (
                <li className="text-[14px] text-muted">
                  {(() => {
                    // A rule with no trade of its own is usually a gate: copying only happens while it holds.
                    const gated = strategy.actions.filter((x) => x.type === "copy" && x.on.includes(r.id));
                    if (gated.length) return "Copying only happens while this is true.";
                    const later = rules.findIndex((x) => x.when.some((w) => w.includes(`rule ${i + 1}`)));
                    return later >= 0 ? `Used by rule ${later + 1}.` : "No action attached.";
                  })()}
                </li>
              )}
            </ul>
          </div>
        </div>
      ))}
    </div>
  );
}
