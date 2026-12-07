import { describe, expect, it } from "vitest";
import { applyLegacyEnv } from "../src/lib/legacy-env.ts";

describe("legacy env names", () => {
  it("copies an old WEFT_ setting to its JINX_ name", () => {
    expect(applyLegacyEnv({ WEFT_SOL_LIVE: "1" }).JINX_SOL_LIVE).toBe("1");
  });
  it("lets the JINX_ name win when both are set", () => {
    expect(applyLegacyEnv({ WEFT_SOL_LIVE: "1", JINX_SOL_LIVE: "0" }).JINX_SOL_LIVE).toBe("0");
  });
});
