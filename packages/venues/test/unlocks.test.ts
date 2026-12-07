import { describe, expect, it } from "vitest";
import { unlockFields, unlockProject } from "../src/signals/unlocks.ts";

const DAY = 86_400;

describe("token unlocks", () => {
  const now = Date.UTC(2026, 9, 20) / 1000;
  const e = {
    documentedData: {
      data: [
        { label: "Team", data: [{ timestamp: now - 10 * DAY, unlocked: 100 }, { timestamp: now, unlocked: 100 }, { timestamp: now + 2 * DAY, unlocked: 120 }] },
        { label: "Public", data: [{ timestamp: now - 10 * DAY, unlocked: 900 }, { timestamp: now, unlocked: 900 }] },
      ],
    },
    metadata: {
      events: [
        { timestamp: now - 5 * DAY, noOfTokens: [10], unlockType: "cliff" },
        { timestamp: now + 2 * DAY, noOfTokens: [15], unlockType: "cliff" },
        { timestamp: now + 2 * DAY, noOfTokens: [5], unlockType: "cliff" },
        { timestamp: now + DAY, noOfTokens: [1, 1], unlockType: "linear" },
      ],
    },
    supplyMetrics: { maxSupply: 2_000 },
  };

  it("finds the next and last cliff (same-moment cliffs as one) and sizes them against what's unlocked now", () => {
    expect(unlockFields(e, now * 1000)).toEqual({ hours_until: 48, unlock_tokens: 20, unlock_pct: 2, hours_since: 120, last_unlock_pct: 1, unlocked_pct: 50 });
  });

  it("has no next unlock once the schedule is done", () => {
    expect(unlockFields(e, (now + 3 * DAY) * 1000)).toMatchObject({ hours_until: null, unlock_pct: null, hours_since: 24 });
    expect(unlockFields({}, now * 1000)).toBeNull();
  });

  it("knows common coins' projects", () => {
    expect(unlockProject("arb")).toBe("arbitrum-foundation");
    expect(unlockProject("$SUI")).toBe("sui-foundation");
    expect(unlockProject("XYZ")).toBeNull();
    expect(unlockProject("XYZ", "Some-Project")).toBe("some-project");
  });
});
