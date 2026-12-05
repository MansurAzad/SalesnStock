/**
 * Pure highlight helpers for search results.
 *
 * The search term is treated as plain text, never as a regular expression and
 * never as HTML: segments are rendered as React text nodes, so a query such
 * as `<img src=x onerror=alert(1)>` can only ever match literally and can
 * never inject markup.
 */

/** One piece of a highlighted string: `match` pieces are the search term. */
export interface HighlightSegment {
  text: string;
  match: boolean;
}

/**
 * Split `text` into segments around every case-insensitive occurrence of
 * `query`. Regex special characters in the query are escaped first.
 *
 * - Empty query → the whole text as a single non-matching segment.
 * - No occurrence → the whole text as a single non-matching segment.
 */
export function highlightSegments(text: string, query: string): HighlightSegment[] {
  if (!text) return [];
  if (!query) return [{ text, match: false }];
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const parts = text.split(new RegExp(`(${escaped})`, "gi"));
  return parts
    .filter((part) => part.length > 0)
    .map((part) => ({ text: part, match: part.toLowerCase() === query.toLowerCase() }));
}
