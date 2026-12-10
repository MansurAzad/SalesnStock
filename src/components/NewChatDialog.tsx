import { useEffect, useMemo, useState } from "react";
import { Search, Users } from "lucide-react";
import {
  createGroupConversation,
  ensureDirectConversation,
  fetchUserDirectory,
  groupDirectoryUsers,
  type ChatConversation,
  type ChatUser,
} from "@/lib/chat";
import { roleLabel } from "@/lib/erp";
import { useT } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { avatarColorFor, initialsFor } from "./ChatList";

/**
 * Start a chat: pick one person for a direct chat, or switch to group
 * mode, name the group and tick members. The directory is grouped by
 * role then branch (groupDirectoryUsers) with a search box; a user
 * holding several roles appears under each of them.
 */
export function NewChatDialog({
  open,
  onOpenChange,
  myId,
  onOpenConversation,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  myId: string;
  onOpenConversation: (conv: ChatConversation) => void;
}) {
  const { t } = useT();
  const [mode, setMode] = useState<"direct" | "group">("direct");
  const [search, setSearch] = useState("");
  const [users, setUsers] = useState<ChatUser[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [groupTitle, setGroupTitle] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());

  useEffect(() => {
    if (!open) return;
    setSearch("");
    setError(null);
    setGroupTitle("");
    setSelected(new Set());
    setLoading(true);
    void fetchUserDirectory()
      .then((rows) => setUsers(rows.filter((u) => u.id !== myId)))
      .catch((e: unknown) => {
        setError(e instanceof Error ? e.message : t("Could not load people"));
      })
      .finally(() => setLoading(false));
  }, [open, myId, t]);

  const groups = useMemo(() => {
    const q = search.trim().toLowerCase();
    const filtered = q
      ? users.filter(
          (u) => u.name.toLowerCase().includes(q) || (u.email ?? "").toLowerCase().includes(q),
        )
      : users;
    return groupDirectoryUsers(filtered);
  }, [users, search]);

  const toggleMember = (id: string) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const openDirect = async (user: ChatUser) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const conv = await ensureDirectConversation(user.id);
      onOpenChange(false);
      onOpenConversation(conv);
    } catch (e) {
      setError(e instanceof Error ? e.message : t("Could not start the chat"));
    } finally {
      setBusy(false);
    }
  };

  const createGroup = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const conv = await createGroupConversation(groupTitle, [...selected]);
      onOpenChange(false);
      onOpenConversation(conv);
    } catch (e) {
      setError(e instanceof Error ? e.message : t("Could not create the group"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[85dvh] flex-col sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("New chat")}</DialogTitle>
        </DialogHeader>

        <div className="flex rounded-md bg-accent p-0.5" role="tablist" aria-label={t("New chat")}>
          {(["direct", "group"] as const).map((m) => (
            <button
              key={m}
              type="button"
              role="tab"
              aria-selected={mode === m}
              onClick={() => setMode(m)}
              className={`flex-1 rounded px-3 py-1.5 text-sm font-semibold ${
                mode === m ? "bg-card shadow-sm" : "text-muted-foreground"
              }`}
            >
              {m === "direct" ? t("New chat") : t("New group")}
            </button>
          ))}
        </div>

        {mode === "group" && (
          <div>
            <label htmlFor="chat-group-title" className="mb-1 block text-sm font-medium">
              {t("Group name")}
            </label>
            <Input
              id="chat-group-title"
              value={groupTitle}
              onChange={(e) => setGroupTitle(e.target.value)}
              placeholder={t("Group name")}
              maxLength={100}
            />
          </div>
        )}

        <div className="relative">
          <Search className="absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t("Search by name or email")}
            aria-label={t("Search by name or email")}
            className="pl-9"
          />
        </div>

        {error && <p className="text-sm text-destructive">{error}</p>}

        <div className="min-h-0 flex-1 overflow-y-auto">
          {loading ? (
            <p className="py-8 text-center text-sm text-muted-foreground">{t("Loading…")}</p>
          ) : groups.length === 0 ? (
            <p className="py-8 text-center text-sm text-muted-foreground">{t("No one found")}</p>
          ) : (
            groups.map((group) => (
              <div key={group.role} className="mb-3">
                <div className="px-1 py-1 text-xs font-bold tracking-wide text-muted-foreground uppercase">
                  {roleLabel[group.role] ?? group.role}
                </div>
                {group.branches.map((branch) => (
                  <div key={branch.branchName}>
                    <div className="px-1 text-xs font-semibold text-muted-foreground">
                      {branch.branchName}
                    </div>
                    <ul>
                      {branch.users.map((user) => {
                        const checked = selected.has(user.id);
                        return (
                          <li key={`${group.role}:${user.id}`}>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() =>
                                mode === "direct" ? void openDirect(user) : toggleMember(user.id)
                              }
                              aria-pressed={mode === "group" ? checked : undefined}
                              className="flex w-full items-center gap-3 rounded-md px-2 py-2 text-left hover:bg-accent disabled:opacity-50"
                            >
                              {mode === "group" && (
                                <span
                                  aria-hidden
                                  className={`flex h-5 w-5 shrink-0 items-center justify-center rounded border text-xs font-bold ${
                                    checked
                                      ? "border-primary bg-primary text-primary-foreground"
                                      : "border-muted-foreground/40"
                                  }`}
                                >
                                  {checked ? "✓" : ""}
                                </span>
                              )}
                              <span
                                aria-hidden
                                className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-xs font-bold text-white ${avatarColorFor(user.name)}`}
                              >
                                {initialsFor(user.name)}
                              </span>
                              <span className="min-w-0 flex-1">
                                <span className="block truncate text-sm font-semibold">
                                  {user.name}
                                </span>
                                <span className="block truncate text-xs text-muted-foreground">
                                  {user.email ?? ""}
                                </span>
                              </span>
                              {mode === "group" && (
                                <Users className="h-4 w-4 shrink-0 text-muted-foreground" />
                              )}
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                ))}
              </div>
            ))
          )}
        </div>

        {mode === "group" && (
          <Button
            onClick={() => void createGroup()}
            disabled={busy || groupTitle.trim().length === 0 || selected.size === 0}
          >
            {busy ? t("Creating…") : `${t("Create group")} (${selected.size})`}
          </Button>
        )}
      </DialogContent>
    </Dialog>
  );
}
