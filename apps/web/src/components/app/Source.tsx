"use client";
import type { Evidence } from "@jinx/strategy";

/** What a trade reacted to: the post (quoted) or event, with a link to see it where it happened. */

export function sourceLabel(url: string): string {
  if (/x\.com|twitter\.com/.test(url)) return "View the post";
  if (/solscan\.io\/tx/.test(url)) return "View the transaction";
  if (/phoenix\.trade/.test(url)) return "View on Phoenix";
  if (/jup\.ag/.test(url)) return "View on Jupiter";
  if (/polymarket\.com/.test(url)) return "View on Polymarket";
  return "Open";
}

export function SourceLink({ source, className = "" }: { source?: Evidence | null; className?: string }) {
  if (!source || (!source.url && !source.text)) return null;
  return (
    <div className={`mt-1.5 rounded-[8px] border border-line bg-paper-2/60 px-3 py-2 ${className}`}>
      {source.text && (
        <p className="line-clamp-3 text-[13px] leading-relaxed text-ink-2">
          {source.author && <span className="font-medium text-ink">@{source.author.replace(/^@/, "")} </span>}“{source.text}”
        </p>
      )}
      {source.url && (
        <a href={source.url} target="_blank" rel="noopener noreferrer" className="mt-1 inline-block text-[12.5px] font-medium text-ink-2 hover:text-ink">
          {sourceLabel(source.url)} ↗
        </a>
      )}
    </div>
  );
}
