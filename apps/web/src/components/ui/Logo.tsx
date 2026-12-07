import { brand } from "@/config/brand";
import { LOCKUP, MARK, WORDMARK } from "./logo-paths";

/**
 * The mark: a black cat's head, one silhouette, with two slit pupils cut through it.
 * Drawn in currentColor with an even-odd fill, so the eyes show whatever is behind the mark.
 * The paths come from scripts/brand-assets.mjs, which also writes the favicons and app icons.
 */
export function LogoMark({ size = 22, className = "" }: { size?: number; className?: string }) {
  const b = MARK.box;
  return (
    <svg width={size} height={size} viewBox={`${b.x} ${b.y} ${b.w} ${b.h}`} className={className} aria-hidden fill="currentColor">
      <path fillRule="evenodd" d={MARK.d} />
    </svg>
  );
}

/** "Jinx" in Archivo, width 125, as outlines. */
export function Wordmark({ height = 16, className = "" }: { height?: number; className?: string }) {
  const b = WORDMARK.box;
  return (
    <svg height={height} width={(height * b.w) / b.h} viewBox={`${b.x} ${b.y} ${b.w} ${b.h}`} className={className} aria-hidden fill="currentColor">
      <path d={WORDMARK.d} />
    </svg>
  );
}

/** Mark and wordmark together. `height` is the height of the mark. */
export function Logo({ height = 20, className = "" }: { height?: number; className?: string }) {
  return (
    <svg
      role="img"
      aria-label={brand.name}
      height={height}
      width={(height * LOCKUP.w) / LOCKUP.h}
      viewBox={`0 0 ${LOCKUP.w} ${LOCKUP.h}`}
      className={`shrink-0 text-ink ${className}`}
      fill="currentColor"
    >
      <path fillRule="evenodd" transform={LOCKUP.mark} d={MARK.d} />
      <path transform={LOCKUP.word} d={WORDMARK.d} />
    </svg>
  );
}
