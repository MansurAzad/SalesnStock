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
      const roles = (data ?? []).map((r) => r.role as string);
      if (roles.includes("owner")) throw redirect({ to: "/boss", search });
      // An SR-only account has no dashboard menu; land on Retailers.
      if (roles.includes("sr") && roles.length === 1) throw redirect({ to: "/retailers", search });
    }
    throw redirect({ to: "/dashboard", search });
  },
});
