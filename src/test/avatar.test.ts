import { describe, expect, it } from "vitest";
import {
  AVATAR_MAX_PX,
  avatarColorFor,
  avatarPathFor,
  initialsFor,
  isOwnAvatarPath,
  resizedDimensions,
} from "@/lib/avatar";

describe("profile photo helpers (0084)", () => {
  it("builds the own-folder storage path", () => {
    expect(avatarPathFor("user-1", "abc-123")).toBe("user-1/avatar/abc-123.jpg");
  });

  it("recognises only my own avatar paths", () => {
    expect(isOwnAvatarPath("user-1/avatar/x.jpg", "user-1")).toBe(true);
    expect(isOwnAvatarPath("user-1/avatar/x.PNG", "user-1")).toBe(true);
    expect(isOwnAvatarPath("user-2/avatar/x.jpg", "user-1")).toBe(false);
    expect(isOwnAvatarPath("user-1/other/x.jpg", "user-1")).toBe(false);
    expect(isOwnAvatarPath("user-1/avatar/../x.jpg", "user-1")).toBe(false);
    expect(isOwnAvatarPath("user-1/avatar/x.gif", "user-1")).toBe(false);
    expect(isOwnAvatarPath(null, "user-1")).toBe(false);
    expect(isOwnAvatarPath("user-1/avatar/x.jpg", "")).toBe(false);
  });

  it("shrinks the longest side to 512px keeping aspect ratio", () => {
    expect(resizedDimensions(4000, 3000)).toEqual({ width: 512, height: 384 });
    expect(resizedDimensions(3000, 4000)).toEqual({ width: 384, height: 512 });
    expect(resizedDimensions(1024, 1024)).toEqual({ width: 512, height: 512 });
    expect(resizedDimensions(2000, 500, 1000)).toEqual({ width: 1000, height: 250 });
    expect(AVATAR_MAX_PX).toBe(512);
  });

  it("never upscales a small photo", () => {
    expect(resizedDimensions(200, 100)).toEqual({ width: 200, height: 100 });
    expect(resizedDimensions(512, 512)).toEqual({ width: 512, height: 512 });
  });

  it("survives degenerate dimensions", () => {
    expect(resizedDimensions(0, 0)).toEqual({ width: 1, height: 1 });
    expect(resizedDimensions(Number.NaN, 100)).toEqual({ width: 1, height: 1 });
    expect(resizedDimensions(10000, 10)).toEqual({ width: 512, height: 1 });
  });

  it("initials + colour fallback are stable", () => {
    expect(initialsFor("Rahim Uddin")).toBe("RU");
    expect(initialsFor("  Amina ")).toBe("A");
    expect(initialsFor("")).toBe("?");
    expect(avatarColorFor("Rahim Uddin")).toBe(avatarColorFor("Rahim Uddin"));
    expect(avatarColorFor("Rahim Uddin")).toMatch(/^bg-/);
  });
});
