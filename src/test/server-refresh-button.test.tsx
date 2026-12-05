import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { ServerRefreshButton } from "@/components/ServerRefreshButton";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function Probe({ fetchFn }: { fetchFn: () => Promise<string> }) {
  const { data } = useQuery({ queryKey: ["customers", "b1"], queryFn: fetchFn });
  return <div data-testid="probe">{data ?? "…"}</div>;
}

function setup() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return { qc };
}

describe("ServerRefreshButton", () => {
  it("renders the default label", () => {
    const { qc } = setup();
    render(
      <QueryClientProvider client={qc}>
        <ServerRefreshButton queryKeys={[["customers"]]} />
      </QueryClientProvider>,
    );
    expect(screen.getByRole("button", { name: "Refresh from server" })).toBeInTheDocument();
  });

  it("renders a custom label when given", () => {
    const { qc } = setup();
    render(
      <QueryClientProvider client={qc}>
        <ServerRefreshButton queryKeys={[["customers"]]} label="Refresh list" />
      </QueryClientProvider>,
    );
    expect(screen.getByRole("button", { name: "Refresh list" })).toBeInTheDocument();
  });

  it("invalidates every key it is given and refetches the active list", async () => {
    const { qc } = setup();
    let gate = deferred<string>();
    const fetchFn = vi.fn(() => gate.promise);
    const invalidateSpy = vi.spyOn(qc, "invalidateQueries");

    render(
      <QueryClientProvider client={qc}>
        <Probe fetchFn={fetchFn} />
        <ServerRefreshButton queryKeys={[["customers"], ["customer-dues"]]} />
      </QueryClientProvider>,
    );

    gate.resolve("first");
    await waitFor(() => expect(screen.getByTestId("probe")).toHaveTextContent("first"));
    expect(fetchFn).toHaveBeenCalledTimes(1);

    // Hold the refetch open so the loading state is observable.
    gate = deferred<string>();
    fireEvent.click(screen.getByRole("button", { name: "Refresh from server" }));

    await waitFor(() => expect(screen.getByRole("button", { name: "Refreshing…" })).toBeDisabled());
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["customers"] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["customer-dues"] });
    expect(invalidateSpy).toHaveBeenCalledTimes(2);
    // The active customers query was refetched, not just marked stale.
    expect(fetchFn).toHaveBeenCalledTimes(2);

    gate.resolve("second");
    await waitFor(() => expect(screen.getByTestId("probe")).toHaveTextContent("second"));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Refresh from server" })).toBeEnabled(),
    );
  });

  it("does nothing on a second click while a refresh is in flight", async () => {
    const { qc } = setup();
    let gate = deferred<string>();
    const fetchFn = vi.fn(() => gate.promise);
    const invalidateSpy = vi.spyOn(qc, "invalidateQueries");

    render(
      <QueryClientProvider client={qc}>
        <Probe fetchFn={fetchFn} />
        <ServerRefreshButton queryKeys={[["customers"]]} />
      </QueryClientProvider>,
    );

    gate.resolve("first");
    await waitFor(() => expect(screen.getByTestId("probe")).toHaveTextContent("first"));

    gate = deferred<string>();
    const button = screen.getByRole("button", { name: "Refresh from server" });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(screen.getByRole("button", { name: "Refreshing…" })).toBeDisabled());
    // Only the first click invalidated; the second was ignored while busy.
    expect(invalidateSpy).toHaveBeenCalledTimes(1);

    gate.resolve("second");
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Refresh from server" })).toBeEnabled(),
    );
  });
});
