type PageResponse<T> = {
  data: T[] | null;
  error: { message: string } | null;
};

type PageQuery<T> = {
  range: (from: number, to: number) => PromiseLike<PageResponse<T>>;
  order?: (column: string, options?: { ascending?: boolean }) => PageQuery<T>;
};

export type FetchAllPagesOptions = {
  /**
   * Unique column appended as the final ORDER BY term so offset paging is
   * stable. Ordering by a non-unique column alone (created_at, name, …)
   * lets Postgres return tied rows in any order between page requests, so
   * a row can be duplicated across pages or skipped entirely. Pass "id"
   * for tables with an id primary key, or the actual unique column
   * (e.g. "client_ref" for offline_ops). Callers that already order by a
   * unique column may omit it; callers with no ORDER BY at all should add
   * one (plus this tiebreaker) — unordered offset paging is unstable.
   */
  tiebreaker?: string;
};

export async function fetchAllPages<T>(
  query: PageQuery<T>,
  pageSize = 1000,
  options: FetchAllPagesOptions = {},
): Promise<T[]> {
  const ordered =
    options.tiebreaker && typeof query.order === "function"
      ? query.order(options.tiebreaker, { ascending: true })
      : query;
  const rows: T[] = [];

  for (let from = 0; ; from += pageSize) {
    const { data, error } = await ordered.range(from, from + pageSize - 1);
    if (error) throw error;
    const page = data ?? [];
    rows.push(...page);
    if (page.length < pageSize) return rows;
  }
}

/**
 * Tables missing from the generated Database types (e.g.
 * accessory_stock) still need typed-enough queries. This returns a
 * minimal chainable builder; callers cast rows to their row type.
 */
export type UntypedResult = {
  data: unknown[] | null;
  error: { message: string } | null;
  count: number | null;
};
export type UntypedQuery = PromiseLike<UntypedResult> & {
  select: (columns: string, options?: object) => UntypedQuery;
  eq: (column: string, value: unknown) => UntypedQuery;
  in: (column: string, values: readonly unknown[]) => UntypedQuery;
  order: (column: string, options?: { ascending?: boolean }) => UntypedQuery;
  limit: (count: number) => UntypedQuery;
  range: (from: number, to: number) => PromiseLike<UntypedResult>;
};
export function untypedFrom(client: unknown, table: string): UntypedQuery {
  return (client as { from: (t: string) => UntypedQuery }).from(table);
}
