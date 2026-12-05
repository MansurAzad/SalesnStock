import { createRef } from "react";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, renderHook } from "@testing-library/react";
import { isEditableTarget, useEscapeKey, useSearchShortcuts } from "@/lib/search-shortcuts";

describe("search shortcuts", () => {
  it("focuses the search input on '/' and ignores '/' while typing in a field", () => {
    const inputRef = createRef<HTMLInputElement>();
    render(<input ref={inputRef} data-testid="search" />);
    renderHook(() => useSearchShortcuts({ inputRef }));
    expect(document.activeElement).not.toBe(inputRef.current);

    fireEvent.keyDown(window, { key: "/" });
    expect(document.activeElement).toBe(inputRef.current);

    // Typing "/" inside another input must not steal focus.
    const other = document.createElement("input");
    document.body.appendChild(other);
    other.focus();
    fireEvent.keyDown(other, { key: "/" });
    expect(document.activeElement).toBe(other);
    other.remove();
  });

  it("calls onEscape on Esc and does nothing when disabled", () => {
    const onEscape = vi.fn();
    const inputRef = createRef<HTMLInputElement>();
    const { rerender } = renderHook(
      ({ enabled }) => useSearchShortcuts({ inputRef, onEscape, enabled }),
      { initialProps: { enabled: true } },
    );
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onEscape).toHaveBeenCalledTimes(1);
    rerender({ enabled: false });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onEscape).toHaveBeenCalledTimes(1);
  });

  it("useEscapeKey calls back on Esc only", () => {
    const onEscape = vi.fn();
    renderHook(() => useEscapeKey(onEscape));
    fireEvent.keyDown(window, { key: "Enter" });
    expect(onEscape).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onEscape).toHaveBeenCalledTimes(1);
  });

  it("isEditableTarget recognises inputs, textareas and contenteditable", () => {
    expect(isEditableTarget(document.createElement("input"))).toBe(true);
    expect(isEditableTarget(document.createElement("textarea"))).toBe(true);
    const editable = document.createElement("div");
    // setAttribute (not the .contentEditable property): jsdom does not
    // reflect the property onto the attribute for detached nodes.
    editable.setAttribute("contenteditable", "true");
    expect(isEditableTarget(editable)).toBe(true);
    expect(isEditableTarget(document.createElement("div"))).toBe(false);
    expect(isEditableTarget(null)).toBe(false);
  });
});
