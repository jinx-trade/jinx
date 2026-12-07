import { Section, grid } from "./Section";

const CAN = ["Open and close positions on Phoenix", "Place stops and take-profits", "Buy and sell prediction shares on Jupiter"];
const CANNOT = ["Withdraw your money", "Send funds to any other address", "Trade a strategy you have not started"];

const GUARDS: [string, string][] = [
  ["Practice first", "Any strategy can run with pretend money at real prices, or as alerts only. Nothing real moves until you start it for real."],
  ["Your amount, your stop", "A strategy trades with the amount you give it. Write a stop or a target in the sentence and it goes on with the order."],
  ["Stop any time", "Hold the stop button and Jinx closes everything the strategy holds."],
  ["Your wallet", "Sign in with email and you get your own Solana wallet, secured by Privy. You can export it to Phantom whenever you like."],
];

export function Safety() {
  return (
    <Section
      id="safety"
      title="Your money stays in your wallet"
      lead="Jinx gets a key that can place trades for the strategies you have started. That key cannot withdraw or send funds anywhere."
    >
      <div className={`${grid} gap-y-12`}>
        <Ledger title="What the agent's key can do" items={CAN} mark="can" className="col-span-4 sm:col-span-6" />
        <Ledger title="What it cannot do" items={CANNOT} mark="cannot" className="col-span-4 sm:col-span-6" />
      </div>

      <dl className="mt-20 grid gap-x-6 gap-y-10 sm:grid-cols-2 lg:grid-cols-4">
        {GUARDS.map(([t, b]) => (
          <div key={t}>
            <dt className="text-[15px] font-medium text-ink">{t}</dt>
            <dd className="mt-2 text-[14.5px] leading-[1.55] text-ink-2">{b}</dd>
          </div>
        ))}
      </dl>
    </Section>
  );
}

function Ledger({ title, items, mark, className }: { title: string; items: string[]; mark: "can" | "cannot"; className: string }) {
  return (
    <div className={className}>
      <p className="folio border-b border-line pb-3">{title}</p>
      <ul>
        {items.map((t) => (
          <li key={t} className="flex items-center gap-4 border-b border-line py-4 text-[17px] tracking-[-0.01em] text-ink">
            <span className="grid h-5 w-5 shrink-0 place-items-center" aria-hidden>
              {mark === "can" ? (
                <svg width="13" height="13" viewBox="0 0 13 13" fill="none" className="text-ink">
                  <path d="M1.5 7 5 10.5 11.5 2.5" stroke="currentColor" strokeWidth="1.5" />
                </svg>
              ) : (
                <svg width="11" height="11" viewBox="0 0 11 11" fill="none" className="text-rubric">
                  <path d="M1 1l9 9M10 1l-9 9" stroke="currentColor" strokeWidth="1.5" />
                </svg>
              )}
            </span>
            <span className={mark === "cannot" ? "text-ink-2" : undefined}>{t}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
