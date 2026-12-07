import type { Evidence, Signal, SignalKind, SignalSnapshot } from "@jinx/strategy";
import type { SignalProvider } from "../types.ts";

export type SignalOf<K extends SignalKind> = Extract<Signal, { kind: K }>;
export type Fields = SignalSnapshot["fields"];
/** Values plus what was seen (a post that matched), for a fetcher that has something to show. */
export interface WithEvidence {
  withEvidence: true;
  fields: Fields;
  evidence: Evidence[];
}
const isWithEvidence = (x: Fields | WithEvidence): x is WithEvidence => (x as WithEvidence).withEvidence === true;

/**
 * A signal's data source is down in a way the run should say (Jinx's account with it is out of
 * credits or refused): the message is shown on the run as it is, so it's written for the user.
 */
export class SignalUnavailableError extends Error {}

/**
 * Wrap a fetcher as a SignalProvider that never throws: any error → null
 * (the evaluator treats the signal as unknown). Pass `onError` to log. A SignalUnavailableError is
 * the exception: it goes on to the engine, which shows it on the run.
 */
export function defineProvider<K extends SignalKind>(
  kinds: readonly K[],
  mode: "live" | "simulated",
  fetcher: (signal: SignalOf<K>, now: number) => Promise<Fields | WithEvidence | null>,
  onError?: (kind: SignalKind, err: unknown) => void
): SignalProvider {
  return {
    kinds,
    mode,
    async fetch(signal: Signal, now: number): Promise<SignalSnapshot | null> {
      if (!(kinds as readonly SignalKind[]).includes(signal.kind)) return null;
      try {
        const got = await fetcher(signal as SignalOf<K>, now);
        if (!got) return null;
        // A fetcher may hand back what it saw (a post) alongside the values.
        if (isWithEvidence(got)) return { asOf: now, fields: got.fields, ...(got.evidence.length ? { evidence: got.evidence } : {}) };
        return { asOf: now, fields: got };
      } catch (err) {
        onError?.(signal.kind, err);
        if (err instanceof SignalUnavailableError) throw err;
        return null;
      }
    },
  };
}
