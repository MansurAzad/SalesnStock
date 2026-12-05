import { useEffect, type RefObject } from "react";

/**
 * True when a keyboard event target is a field the user is already typing in.
 * Shortcut keys are ignored there so "/" never hijacks text entry.
 */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  // Attribute check as well: jsdom reports isContentEditable=false on
  // detached nodes, and it covers contenteditable=""/"plaintext-only" too.
  const attr = target.getAttribute("contenteditable");
  if (attr !== null && attr.toLowerCase() !== "false") return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

export interface SearchShortcutOptions {
  /** The search input to focus when "/" is pressed. */
  inputRef: RefObject<HTMLInputElement | null>;
  /**
   * Called when Esc is pressed — e.g. close the command palette / dialog.
   * When omitted, Esc just blurs the search input if it is focused.
   */
  onEscape?: () => void;
  /** Set false to suspend the shortcuts (e.g. while a modal owns the keyboard). */
  enabled?: boolean;
}

/**
 * Keyboard shortcuts for search, reusable on any page:
 * - `/` focuses the given search input (unless the user is already typing
 *   in a field, or holding Ctrl/Cmd/Alt).
 * - `Esc` calls `onEscape` (close palette/dialog), or blurs the input.
 *
 * Wiring example (global search palette):
 * ```tsx
 * const inputRef = useRef<HTMLInputElement>(null);
 * useSearchShortcuts({ inputRef, onEscape: () => setPaletteOpen(false) });
 * <Input ref={inputRef} ... />
 * ```
 */
export function useSearchShortcuts({
  inputRef,
  onEscape,
  enabled = true,
}: SearchShortcutOptions): void {
  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "/" && !e.metaKey && !e.ctrlKey && !e.altKey && !isEditableTarget(e.target)) {
        e.preventDefault();
        inputRef.current?.focus();
        inputRef.current?.select();
      } else if (e.key === "Escape") {
        if (onEscape) {
          onEscape();
        } else if (document.activeElement === inputRef.current) {
          inputRef.current?.blur();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [inputRef, onEscape, enabled]);
}

/**
 * Minimal Esc-only hook for a palette/dialog that has no search input:
 * `useEscapeKey(() => setOpen(false))`.
 */
export function useEscapeKey(onEscape: () => void, enabled = true): void {
  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onEscape();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onEscape, enabled]);
}
