import { Button } from "../ui/Button";
import { grid, wrap } from "./Section";

export function Closing() {
  return (
    <section className="pb-28 sm:pb-36">
      <div className={wrap}>
        <div className={`${grid} items-end border-t border-ink pt-12 sm:pt-16`}>
          <h2 className="display col-span-4 max-w-[12em] text-[clamp(2.4rem,5.4vw,5.2rem)] leading-[1] text-ink sm:col-span-12 lg:col-span-8">Try a rule with pretend money first.</h2>
          <div className="col-span-4 mt-8 sm:col-span-8 lg:col-span-4 lg:mt-0">
            <p className="max-w-[22rem] text-[15px] leading-[1.55] text-ink-2">Practice runs use real prices and real fees, and nothing is bought or sold. Start it for real when you trust it.</p>
            <Button href="/new" size="lg" arrow className="mt-6">
              Open the app
            </Button>
          </div>
        </div>
      </div>
    </section>
  );
}
