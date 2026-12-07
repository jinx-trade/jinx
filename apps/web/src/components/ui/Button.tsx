import type { ReactNode } from "react";

type Variant = "primary" | "secondary" | "quiet";
type Size = "sm" | "md" | "lg";

/* Printed buttons: square-shouldered, hairline or solid ink, no glow. */
const base =
  "group/btn inline-flex select-none items-center justify-center gap-2.5 whitespace-nowrap rounded-[3px] font-medium tracking-[-0.005em] transition-[background-color,border-color,color] duration-200 disabled:pointer-events-none disabled:opacity-40";
const sizes: Record<Size, string> = {
  sm: "h-8 px-3 text-[13px]",
  md: "h-10 px-4 text-[14px]",
  lg: "h-12 px-5 text-[15px]",
};
const variants: Record<Variant, string> = {
  primary: "bg-ink text-paper hover:bg-ink/88",
  secondary: "border border-line-2 text-ink hover:border-ink",
  quiet: "text-ink-2 hover:text-ink",
};

export function buttonClass(variant: Variant = "primary", size: Size = "md", extra = "") {
  return `${base} ${sizes[size]} ${variants[variant]} ${extra}`;
}

/** A small arrow that moves on hover, for buttons that take you somewhere. */
export function Arrow() {
  return (
    <svg width="14" height="10" viewBox="0 0 14 10" fill="none" aria-hidden className="transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] group-hover/btn:translate-x-[3px]">
      <path d="M0 5h12.5M8.5 1l4 4-4 4" stroke="currentColor" strokeWidth="1.3" />
    </svg>
  );
}

export function Button({
  children,
  href,
  onClick,
  variant = "primary",
  size = "md",
  className = "",
  type = "button",
  disabled,
  arrow,
}: {
  children: ReactNode;
  href?: string;
  onClick?: () => void;
  variant?: Variant;
  size?: Size;
  className?: string;
  type?: "button" | "submit";
  disabled?: boolean;
  arrow?: boolean;
}) {
  const cls = buttonClass(variant, size, className);
  const inner = (
    <>
      {children}
      {arrow && <Arrow />}
    </>
  );
  if (href)
    return (
      <a href={href} className={cls} onClick={onClick}>
        {inner}
      </a>
    );
  return (
    <button type={type} className={cls} onClick={onClick} disabled={disabled}>
      {inner}
    </button>
  );
}
