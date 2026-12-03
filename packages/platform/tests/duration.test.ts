import { describe, expect, it } from "bun:test";
import { durationMs } from "../src/workflow/duration";

describe("durationMs", () => {
  it("reads numbers as milliseconds", () => {
    expect(durationMs(1500)).toBe(1500);
  });

  it("reads Workflows duration text", () => {
    expect(durationMs("1 minute")).toBe(60_000);
    expect(durationMs("30 seconds")).toBe(30_000);
    expect(durationMs("2 hours")).toBe(7_200_000);
    expect(durationMs("7 days")).toBe(604_800_000);
    expect(durationMs("250 ms")).toBe(250);
  });

  it("refuses anything else", () => {
    expect(() => durationMs("soon")).toThrow(/Invalid duration/);
    expect(() => durationMs("5 fortnights")).toThrow(/Invalid duration/);
    expect(() => durationMs(-1)).toThrow(/Invalid duration/);
  });
});
