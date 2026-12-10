import { describe, expect, it } from "vitest";
import { DEFAULT_BUDGETS, scaleBudgets } from "../src/budgets";

describe("context limit", () => {
  it("is the measured policy at the default 180K", () => {
    expect(scaleBudgets(180_000)).toEqual(DEFAULT_BUDGETS);
  });

  it("scales every threshold and window with a smaller limit, keeping the checkpoint size and capping recall", () => {
    const b = scaleBudgets(90_000);
    expect(b).toMatchObject({ ceiling: 90_000, trigger: 80_000, target: 40_000, verbatimWindow: 15_000, intactWindow: 15_000, previousTurn: 10_000, generalHistory: 15_000, retrievedMax: 4_000, projectContextMax: 1_500, summaryMax: DEFAULT_BUDGETS.summaryMax, maxCompactionsPerChat: 5 });
  });

  it("grows the windows with a larger limit but never recalled history or project context", () => {
    const b = scaleBudgets(360_000);
    expect(b).toMatchObject({ ceiling: 360_000, trigger: 320_000, target: 160_000, verbatimWindow: 60_000, retrievedMax: 8_000, projectContextMax: 3_000 });
  });

  it("keeps the limit between 40K and 1M", () => {
    expect(scaleBudgets(10_000).ceiling).toBe(40_000);
    expect(scaleBudgets(5_000_000).ceiling).toBe(1_000_000);
  });
});
