import { useState } from "react";
import { useQueryClient, type QueryKey } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";

/**
 * Manual "refresh from server" button for money lists. Invalidating the
 * given query keys forces a fresh network fetch, bypassing the persisted
 * (IndexedDB) query cache — the fallback when a row was changed or deleted
 * out-of-band (SQL Editor, another device), which no in-app mutation can
 * invalidate. It complements the shorter cache / Realtime work, it does not
 * replace it.
 */
export function ServerRefreshButton({
  queryKeys,
  label = "Refresh from server",
}: {
  /** Query-key prefixes to invalidate, e.g. [["transactions"]]. */
  queryKeys: QueryKey[];
  label?: string;
}) {
  const qc = useQueryClient();
  const [refreshing, setRefreshing] = useState(false);

  async function refresh() {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await Promise.all(queryKeys.map((queryKey) => qc.invalidateQueries({ queryKey })));
    } finally {
      setRefreshing(false);
    }
  }

  return (
    <Button
      variant="outline"
      size="sm"
      onClick={refresh}
      disabled={refreshing}
      title="Fetch the latest data from the server"
    >
      <RefreshCw className={refreshing ? "animate-spin" : ""} />
      {refreshing ? "Refreshing…" : label}
    </Button>
  );
}
