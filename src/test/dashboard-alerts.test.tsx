import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { NeedsAttentionCard, type NeedsAttentionAlert } from "@/components/NeedsAttentionCard";

// A minimal router just so <Link> renders: the card links to the pages
// the dashboard alerts point at, so those routes must exist.
async function renderCard(alert: NeedsAttentionAlert) {
  const rootRoute = createRootRoute({
    component: () => (
      <>
        <NeedsAttentionCard alert={alert} />
        <Outlet />
      </>
    ),
  });
  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => null,
  });
  const customersRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/customers",
    component: () => null,
  });
  const inventoryRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/inventory",
    component: () => null,
  });
  const financeRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/finance",
    component: () => null,
  });
  const expensesRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/expenses",
    component: () => null,
  });
  const routeTree = rootRoute.addChildren([
    indexRoute,
    customersRoute,
    inventoryRoute,
    financeRoute,
    expensesRoute,
  ]);
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  render(<RouterProvider router={router} />);
}

const lowStock: NeedsAttentionAlert = {
  key: "low",
  label: "3 models below reorder level",
  detail: "Samsung Galaxy A15 (2/5), Vivo Y05 (1/3), Oppo A18 (0/4)",
  to: "/inventory",
  danger: true,
};

describe("NeedsAttentionCard (Dashboard warnings on mobile)", () => {
  it("shows the full detail instead of truncating it to one line", async () => {
    await renderCard(lowStock);
    // The whole model list must be readable text, not cut off with an
    // ellipsis: on a phone this list is the point of the card.
    const detail = screen.getByText(lowStock.detail);
    expect(detail).toBeInTheDocument();
    expect(detail).toHaveClass("line-clamp-2");
    expect(detail).not.toHaveClass("truncate");
  });

  it("makes the whole card the tap target and fills its grid cell", async () => {
    await renderCard(lowStock);
    const link = screen.getByRole("link");
    expect(link).toHaveClass("block");
    expect(link.getAttribute("href")).toBe("/inventory");
    // The card stretches to the link's height: equal heights in a
    // two-column row, full-height tap target on mobile.
    expect(link.firstElementChild).toHaveClass("h-full");
  });

  it("marks danger alerts with the destructive border", async () => {
    await renderCard(lowStock);
    expect(screen.getByRole("link").firstElementChild).toHaveClass("border-destructive/40");
  });

  it("renders a non-danger alert without the destructive border", async () => {
    await renderCard({
      key: "finance",
      label: "2 finance cases pending",
      detail: "৳129,997",
      to: "/finance",
      danger: false,
    });
    expect(screen.getByRole("link").firstElementChild).not.toHaveClass("border-destructive/40");
  });
});
