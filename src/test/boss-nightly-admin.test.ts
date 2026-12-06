import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dhakaDate } from "@/lib/date";
import type { BranchDailySummary } from "@/lib/boss-nightly";

const mocks = vi.hoisted(() => {
  const userClient = { auth: { getUser: vi.fn() }, from: vi.fn() };
  const admin = { from: vi.fn() };
  return {
    userClient,
    admin,
    createClient: vi.fn(() => userClient),
    fetchSummaries: vi.fn(),
    deliverBranch: vi.fn(),
  };
});

vi.mock("@supabase/supabase-js", () => ({ createClient: mocks.createClient }));
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: unknown) => options,
}));
vi.mock("@/integrations/supabase/client.server", () => ({ supabaseAdmin: mocks.admin }));
vi.mock("@/lib/boss-nightly.server", () => ({
  fetchBranchDailySummaries: mocks.fetchSummaries,
  deliverNightlyBranch: mocks.deliverBranch,
}));

const USER_JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0LXVzZXIifQ.test-signature";

type QueryResult<T> = { data: T | null; error: { message: string } | null };

/** Chainable Supabase builder that resolves to `result` when awaited. */
function thenableBuilder<T>(result: QueryResult<T>) {
  const builder = {
    select: vi.fn(() => builder),
    eq: vi.fn(() => builder),
    then(
      onfulfilled?: (value: QueryResult<T>) => unknown,
      onrejected?: (reason: unknown) => unknown,
    ) {
      return Promise.resolve(result).then(onfulfilled, onrejected);
    },
  };
  return builder;
}

function settingsBuilder(
  row: Record<string, unknown> | null,
  error: { message: string } | null = null,
) {
  const builder = {
    select: vi.fn(() => builder),
    eq: vi.fn(() => builder),
    maybeSingle: vi.fn(async () => ({ data: row, error })),
  };
  return builder;
}

const FULL_SETTINGS_ROW = {
  nightly_time: "22:00",
  nightly_email: "boss@example.com",
  nightly_telegram_chat_id: "123456789",
  nightly_email_enabled: true,
  nightly_telegram_enabled: true,
};

const summary: BranchDailySummary = {
  branchId: "branch-1",
  branchName: "Vivo Mouchak",
  brand: "Vivo",
  isDealerHouse: false,
  date: "2026-12-05",
  salesCount: 3,
  totalSales: 65997,
  cashCollected: 18363,
  partnerReceivable: 47634,
  expenses: 1200,
  profit: 5400,
  inStockCount: 248,
  inStockValue: 4120000,
};

type GetRoute = {
  server: { handlers: { GET: (args: { request: Request }) => Promise<Response> } };
};
type PostRoute = {
  server: { handlers: { POST: (args: { request: Request }) => Promise<Response> } };
};

async function callStatus(token?: string) {
  const { Route } = await import("@/routes/api/boss-nightly-status");
  const headers: Record<string, string> = {};
  if (token) headers["authorization"] = `Bearer ${token}`;
  return (Route as unknown as GetRoute).server.handlers.GET({
    request: new Request("https://app.test/api/boss-nightly-status", { headers }),
  });
}

async function callTest(token?: string) {
  const { Route } = await import("@/routes/api/boss-nightly-test");
  const headers: Record<string, string> = {};
  if (token) headers["authorization"] = `Bearer ${token}`;
  return (Route as unknown as PostRoute).server.handlers.POST({
    request: new Request("https://app.test/api/boss-nightly-test", {
      method: "POST",
      headers,
    }),
  });
}

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.stubEnv("TELEGRAM_BOT_TOKEN", "tok-secret-test-only");
  vi.stubEnv("RESEND_API_KEY", "re-secret-test-only");
  vi.stubEnv("REMINDER_EMAIL_FROM", "SalesnStock <noreply@example.com>");
  mocks.createClient.mockReturnValue(mocks.userClient);
  mocks.userClient.auth.getUser.mockResolvedValue({ data: { user: { id: "admin-1" } } });
  mocks.userClient.from.mockImplementation(() =>
    thenableBuilder({ data: [{ role: "super_admin" }], error: null }),
  );
  mocks.admin.from.mockImplementation(() => settingsBuilder(FULL_SETTINGS_ROW));
  mocks.fetchSummaries.mockResolvedValue([summary]);
  mocks.deliverBranch.mockResolvedValue({
    branchId: "branch-1",
    branchName: "Vivo Mouchak",
    telegram: { success: true, providerMessageId: "42" },
    email: { success: true, providerMessageId: "email-1" },
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("GET /api/boss-nightly-status", () => {
  it("rejects a missing token with 401", async () => {
    const response = await callStatus();
    expect(response.status).toBe(401);
    expect(mocks.admin.from).not.toHaveBeenCalled();
  });

  it("rejects a signed-in user who is not super_admin with 403", async () => {
    mocks.userClient.from.mockImplementation(() =>
      thenableBuilder({ data: [{ role: "dealer_admin" }], error: null }),
    );
    const response = await callStatus(USER_JWT);
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("Super Admin");
    expect(mocks.admin.from).not.toHaveBeenCalled();
  });

  it("rejects an accountant with 403", async () => {
    mocks.userClient.from.mockImplementation(() =>
      thenableBuilder({ data: [{ role: "accountant" }], error: null }),
    );
    const response = await callStatus(USER_JWT);
    expect(response.status).toBe(403);
    expect(mocks.admin.from).not.toHaveBeenCalled();
  });

  it("allows the owner (the nightly summary is the boss's own delivery)", async () => {
    mocks.userClient.from.mockImplementation(() =>
      thenableBuilder({ data: [{ role: "owner" }], error: null }),
    );
    const response = await callStatus(USER_JWT);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { anyChannelReady: boolean };
    expect(body.anyChannelReady).toBe(true);
  });

  it("fails closed when the roles query errors", async () => {
    mocks.userClient.from.mockImplementation(() =>
      thenableBuilder({ data: null, error: { message: "boom" } }),
    );
    const response = await callStatus(USER_JWT);
    expect(response.status).toBe(403);
  });

  it("authenticates with the caller's session token, never a client role claim", async () => {
    await callStatus(USER_JWT);
    expect(mocks.createClient).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      expect.objectContaining({
        global: { headers: { Authorization: `Bearer ${USER_JWT}` } },
      }),
    );
    expect(mocks.userClient.auth.getUser).toHaveBeenCalledWith(USER_JWT);
  });

  it("returns readiness booleans for a fully configured setup — and no secret values", async () => {
    const response = await callStatus(USER_JWT);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      configuredTime: string;
      cronSchedule: string;
      scheduleMatches: boolean;
      email: { enabled: boolean; addressSet: boolean; serverConfigured: boolean; ready: boolean };
      telegram: { enabled: boolean; chatIdSet: boolean; serverConfigured: boolean; ready: boolean };
      anyChannelReady: boolean;
    };
    expect(body.configuredTime).toBe("22:00");
    expect(body.cronSchedule).toBe("0 16 * * *");
    expect(body.scheduleMatches).toBe(true);
    expect(body.email).toEqual({
      enabled: true,
      addressSet: true,
      serverConfigured: true,
      ready: true,
    });
    expect(body.telegram).toEqual({
      enabled: true,
      chatIdSet: true,
      serverConfigured: true,
      ready: true,
    });
    expect(body.anyChannelReady).toBe(true);
    // Booleans only: no token, no key, no address, no chat id leaks out.
    const raw = JSON.stringify(body);
    expect(raw).not.toContain("tok-secret-test-only");
    expect(raw).not.toContain("re-secret-test-only");
    expect(raw).not.toContain("boss@example.com");
    expect(raw).not.toContain("123456789");
  });

  it("reports a schedule mismatch when the send time moved", async () => {
    mocks.admin.from.mockImplementation(() =>
      settingsBuilder({ ...FULL_SETTINGS_ROW, nightly_time: "21:30" }),
    );
    const response = await callStatus(USER_JWT);
    const body = (await response.json()) as { configuredTime: string; scheduleMatches: boolean };
    expect(body.configuredTime).toBe("21:30");
    expect(body.scheduleMatches).toBe(false);
  });

  it("email is not ready when the server email config is missing", async () => {
    vi.stubEnv("RESEND_API_KEY", "");
    const response = await callStatus(USER_JWT);
    const body = (await response.json()) as {
      email: { serverConfigured: boolean; ready: boolean };
      telegram: { ready: boolean };
      anyChannelReady: boolean;
    };
    expect(body.email.serverConfigured).toBe(false);
    expect(body.email.ready).toBe(false);
    expect(body.telegram.ready).toBe(true);
    expect(body.anyChannelReady).toBe(true);
  });

  it("telegram is not ready without a bot token", async () => {
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "");
    const response = await callStatus(USER_JWT);
    const body = (await response.json()) as {
      telegram: { serverConfigured: boolean; ready: boolean };
      email: { ready: boolean };
    };
    expect(body.telegram.serverConfigured).toBe(false);
    expect(body.telegram.ready).toBe(false);
    expect(body.email.ready).toBe(true);
  });

  it("a settings read failure is a 502", async () => {
    mocks.admin.from.mockImplementation(() => settingsBuilder(null, { message: "boom" }));
    const response = await callStatus(USER_JWT);
    expect(response.status).toBe(502);
  });
});

describe("POST /api/boss-nightly-test", () => {
  it("rejects a dealer_admin with 403", async () => {
    mocks.userClient.from.mockImplementation(() =>
      thenableBuilder({ data: [{ role: "dealer_admin" }], error: null }),
    );
    const response = await callTest(USER_JWT);
    expect(response.status).toBe(403);
    expect(mocks.fetchSummaries).not.toHaveBeenCalled();
  });

  it("allows the owner to test-send", async () => {
    mocks.userClient.from.mockImplementation(() =>
      thenableBuilder({ data: [{ role: "owner" }], error: null }),
    );
    const response = await callTest(USER_JWT);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { sent: number; failed: number };
    expect(body.sent).toBe(2);
    expect(body.failed).toBe(0);
  });

  it("skips when no channel is ready and builds nothing", async () => {
    mocks.admin.from.mockImplementation(() =>
      settingsBuilder({
        ...FULL_SETTINGS_ROW,
        nightly_email_enabled: false,
        nightly_telegram_enabled: false,
      }),
    );
    const response = await callTest(USER_JWT);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      skipped?: string;
      branches: number;
      sent: number;
      failed: number;
      results: unknown[];
    };
    expect(body.skipped).toBe("no_channels_enabled");
    expect(body.branches).toBe(0);
    expect(body.sent).toBe(0);
    expect(body.failed).toBe(0);
    expect(body.results).toEqual([]);
    expect(mocks.fetchSummaries).not.toHaveBeenCalled();
    expect(mocks.deliverBranch).not.toHaveBeenCalled();
  });

  it("sends today's summary through the enabled channels (force path)", async () => {
    const response = await callTest(USER_JWT);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      date: string;
      branches: number;
      sent: number;
      failed: number;
      results: { branchName: string }[];
    };
    const today = dhakaDate(new Date());
    expect(body.date).toBe(today);
    expect(body.branches).toBe(1);
    expect(body.sent).toBe(2);
    expect(body.failed).toBe(0);
    expect(body.results[0]?.branchName).toBe("Vivo Mouchak");
    expect(mocks.fetchSummaries).toHaveBeenCalledWith(mocks.admin, today);
    expect(mocks.deliverBranch).toHaveBeenCalledWith(
      summary,
      expect.objectContaining({ time: "22:00", emailEnabled: true, telegramEnabled: true }),
    );
  });

  it("a schedule mismatch does not block a test send", async () => {
    mocks.admin.from.mockImplementation(() =>
      settingsBuilder({ ...FULL_SETTINGS_ROW, nightly_time: "21:30" }),
    );
    const response = await callTest(USER_JWT);
    const body = (await response.json()) as { sent: number; failed: number };
    expect(body.sent).toBe(2);
    expect(body.failed).toBe(0);
  });

  it("a per-channel failure is reported, not hidden", async () => {
    mocks.deliverBranch.mockResolvedValue({
      branchId: "branch-1",
      branchName: "Vivo Mouchak",
      telegram: { success: false, retryable: false, errorCode: "telegram_not_configured" },
      email: { success: true, providerMessageId: "email-1" },
    });
    const response = await callTest(USER_JWT);
    const body = (await response.json()) as {
      sent: number;
      failed: number;
      results: { telegram: { success: boolean; errorCode?: string } }[];
    };
    expect(body.sent).toBe(1);
    expect(body.failed).toBe(1);
    expect(body.results[0]?.telegram).toEqual({
      success: false,
      retryable: false,
      errorCode: "telegram_not_configured",
    });
  });

  it("a summary build failure is a 502", async () => {
    mocks.fetchSummaries.mockRejectedValue(new Error("db down"));
    const response = await callTest(USER_JWT);
    expect(response.status).toBe(502);
  });
});
