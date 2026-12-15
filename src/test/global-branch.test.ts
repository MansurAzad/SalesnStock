import { describe, expect, it } from "vitest";
import {
  adaptGlobalBranch,
  getGlobalBranch,
  resolvePickerBranch,
  setGlobalBranch,
} from "@/lib/global-branch";

const IDS = ["branch-a", "branch-b"];

describe("global branch selection", () => {
  it("All branches applies to allowAll pages", () => {
    expect(adaptGlobalBranch("all", true, IDS)).toBe("all");
  });

  it("All branches keeps single-branch pages (POS) on their own default", () => {
    expect(adaptGlobalBranch("all", false, IDS)).toBeNull();
  });

  it("a chosen branch applies to every page type", () => {
    expect(adaptGlobalBranch("branch-b", true, IDS)).toBe("branch-b");
    expect(adaptGlobalBranch("branch-b", false, IDS)).toBe("branch-b");
  });

  it("nothing chosen yet keeps page defaults", () => {
    expect(adaptGlobalBranch(null, true, IDS)).toBeNull();
    expect(adaptGlobalBranch(null, false, IDS)).toBeNull();
  });

  it("a stale/inaccessible stored branch is never forced", () => {
    expect(adaptGlobalBranch("deleted-branch", true, IDS)).toBeNull();
    expect(adaptGlobalBranch("deleted-branch", false, IDS)).toBeNull();
  });

  it("store holds the latest explicit choice", () => {
    setGlobalBranch("branch-a");
    expect(getGlobalBranch()).toBe("branch-a");
    setGlobalBranch("all");
    expect(getGlobalBranch()).toBe("all");
    setGlobalBranch("");
    expect(getGlobalBranch()).toBe("all");
  });
});

describe("resolvePickerBranch (live sync regression)", () => {
  it("applies nothing while branches are still loading", () => {
    expect(resolvePickerBranch("branch-b", true, [], "")).toBeNull();
    expect(resolvePickerBranch("all", true, [], "branch-a")).toBeNull();
  });
  it("Dashboard branch overrides a stale local/URL value on every page", () => {
    expect(resolvePickerBranch("branch-b", true, IDS, "branch-a")).toBe("branch-b");
    expect(resolvePickerBranch("branch-b", true, IDS, "all")).toBe("branch-b");
    expect(resolvePickerBranch("branch-b", false, IDS, "branch-a")).toBe("branch-b");
  });
  it("All branches overrides a stale single branch on allowAll pages", () => {
    expect(resolvePickerBranch("all", true, IDS, "branch-a")).toBe("all");
    expect(resolvePickerBranch("all", false, IDS, "branch-a")).toBeNull();
  });
  it("already in sync applies nothing", () => {
    expect(resolvePickerBranch("branch-b", true, IDS, "branch-b")).toBeNull();
    expect(resolvePickerBranch("all", true, IDS, "all")).toBeNull();
  });
});
