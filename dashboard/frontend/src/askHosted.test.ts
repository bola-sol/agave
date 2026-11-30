import { describe, expect, it } from "vitest";
import { earlierOn, modelName, withEarlier } from "./askHosted";

describe("modelName", () => {
  it("names a Claude id as people say it and leaves another as it is", () => {
    expect(modelName("claude-opus-5-5")).toBe("Claude Opus 5.5");
    expect(modelName("claude-fable-5")).toBe("Claude Fable 5");
    expect(modelName("claude-sonnet-4-6")).toBe("Claude Sonnet 4.6");
    expect(modelName("claude-opus-4-20250514")).toBe("Claude Opus 4");
    expect(modelName("claude-sonnet-4-5-20250929")).toBe("Claude Sonnet 4.5");
    expect(modelName("some-other-model")).toBe("some-other-model");
  });
});

describe("earlier questions", () => {
  it("are kept per route, so a viewer's never go to the server", () => {
    let held = withEarlier({ route: null, list: [] }, "viewer", { question: "fees", read_as: "fees" }, 3);
    held = withEarlier(held, "viewer", { question: "tips", read_as: "tips" }, 3);
    expect(earlierOn(held, "viewer").map((entry) => entry.question)).toEqual(["fees", "tips"]);
    expect(earlierOn(held, "owner")).toEqual([]);
    held = withEarlier(held, "owner", { question: "replay", read_as: "replay" }, 3);
    expect(earlierOn(held, "owner").map((entry) => entry.question)).toEqual(["replay"]);
    expect(earlierOn(held, "viewer")).toEqual([]);
  });

  it("keep the newest few", () => {
    let held = { route: null, list: [] } as Parameters<typeof earlierOn>[0];
    for (const question of ["a", "b", "c", "d"]) held = withEarlier(held, "owner", { question, read_as: question }, 3);
    expect(earlierOn(held, "owner").map((entry) => entry.question)).toEqual(["b", "c", "d"]);
  });
});
