/**
 * Official partner logos, unaltered, from each project's own kit or site (public/partners):
 * Solana from solana.com/branding, Jupiter from its developer brand kit, Phoenix from phoenix.trade
 * (it publishes no kit). Light and dark files swap with the theme; they are never recoloured.
 */
const LOGOS = {
  phoenix: { name: "Phoenix", light: "/partners/phoenix-wordmark.svg", dark: "/partners/phoenix-wordmark-dark-bg.svg", ratio: 377 / 61, darkRatio: 195 / 32 },
  jupiter: { name: "Jupiter", light: "/partners/jupiter-wordmark.svg", dark: "/partners/jupiter-wordmark-dark-bg.svg", ratio: 104 / 32, darkRatio: 104 / 32 },
  solana: { name: "Solana", light: "/partners/solana-wordmark.svg", dark: "/partners/solana-wordmark-dark-bg.svg", ratio: 646 / 97, darkRatio: 646 / 96 },
} as const;

export type Partner = keyof typeof LOGOS;

export function PartnerLogo({ name, height = 20, className = "" }: { name: Partner; height?: number; className?: string }) {
  const l = LOGOS[name];
  return (
    <span className={`inline-block ${className}`} role="img" aria-label={l.name}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={l.light} alt="" width={Math.round(height * l.ratio)} height={height} className="logo-light" style={{ height, width: "auto" }} />
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={l.dark} alt="" width={Math.round(height * l.darkRatio)} height={height} className="logo-dark" style={{ height, width: "auto" }} />
    </span>
  );
}
