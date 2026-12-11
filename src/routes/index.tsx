import { createFileRoute, redirect } from "@tanstack/react-router";
import { supabase } from "@/integrations/supabase/client";

export const Route = createFileRoute("/")({
  ssr: false,
  head: () => ({
    meta: [
      { title: "Mobile Dealer ERP" },
      {
        name: "description",
        content: "Multi-branch mobile retail ERP for showrooms and dealer house.",
      },
      { property: "og:title", content: "Mobile Dealer ERP" },
      {
        property: "og:description",
        content: "Multi-branch mobile retail ERP for showrooms and dealer house.",
      },
    ],
  }),
  validateSearch: (search: Record<string, unknown>): { chat?: string; reply?: string } => ({
    ...(typeof search["chat"] === "string" ? { chat: search["chat"] } : {}),
    ...(typeof search["reply"] === "string" ? { reply: search["reply"] } : {}),
  }),
  beforeLoad: async ({ search }) => {
    // The owner account opens straight onto its fullscreen boss
    // dashboard; everyone else keeps the staff dashboard. Signed-out
    // visitors still land on /dashboard, whose guard sends them to /auth.
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (user) {
      const { data } = await supabase.from("user_roles").select("role").eq("user_id", user.id);
      if ((data ?? []).some((r) => r.role === "owner")) throw redirect({ to: "/boss", search });
    }
    throw redirect({ to: "/dashboard", search });
  },
});
