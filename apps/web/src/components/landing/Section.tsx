import type { ReactNode } from "react";

/** The page grid: 12 columns, one measure, used by every landing section. */
export const wrap = "mx-auto w-full max-w-[1320px] px-5 sm:px-8 lg:px-12";
export const grid = "grid grid-cols-4 gap-x-5 sm:grid-cols-12 sm:gap-x-6";

/**
 * A section opens with a hairline across the measure and a headline set wide. The lead, when
 * there is one, sits to the right of the headline on large screens rather than under it, so the
 * sections don't all stack the same way.
 */
export function Section({
  id,
  title,
  lead,
  children,
  className = "",
}: {
  id?: string;
  title: ReactNode;
  lead?: ReactNode;
  children?: ReactNode;
  className?: string;
}) {
  return (
    <section id={id} className={`scroll-mt-20 ${className}`}>
      <div className={wrap}>
        <div className={`${grid} items-end border-t border-ink pt-8 sm:pt-10`}>
          <h2 className="display col-span-4 text-[clamp(2rem,3.9vw,3.5rem)] leading-[1.02] text-ink text-balance sm:col-span-12 lg:col-span-7">{title}</h2>
          {lead && <p className="col-span-4 mt-5 max-w-[30rem] text-[16px] leading-[1.55] text-ink-2 text-pretty sm:col-span-8 lg:col-span-4 lg:col-start-9 lg:mt-0">{lead}</p>}
        </div>
        {children && <div className="pb-28 pt-14 sm:pb-36 sm:pt-16">{children}</div>}
      </div>
    </section>
  );
}
