import { highlightSegments } from "@/lib/highlight";
import { cn } from "@/lib/utils";

export interface HighlightProps {
  /** Full text to display. */
  text: string;
  /** Search term to highlight (case-insensitive, treated as plain text). */
  query: string;
  className?: string;
  /** Extra classes for the `<mark>` around each match. */
  markClassName?: string;
}

/**
 * Renders `text` with every occurrence of `query` wrapped in `<mark>`.
 * Safe by construction: matches are rendered as React text nodes, never via
 * innerHTML, so user-supplied queries cannot inject markup.
 */
export function Highlight({ text, query, className, markClassName }: HighlightProps) {
  const segments = highlightSegments(text, query);
  return (
    <span className={className}>
      {segments.map((segment, i) =>
        segment.match ? (
          <mark
            key={i}
            className={cn(
              "rounded-sm bg-yellow-200 text-inherit dark:bg-yellow-800",
              markClassName,
            )}
          >
            {segment.text}
          </mark>
        ) : (
          <span key={i}>{segment.text}</span>
        ),
      )}
    </span>
  );
}
