import { useEffect, useRef, useState } from "react";
import { ImagePlus, UserMinus, UserPlus, Volume2, VolumeX } from "lucide-react";
import {
  addGroupMembers,
  clearGroupAvatar,
  fetchUserDirectory,
  leaveGroup,
  removeGroupMember,
  renameGroup,
  setConversationMuted,
  uploadGroupAvatar,
  type ChatConversation,
  type ChatUser,
} from "@/lib/chat";
import { roleLabel } from "@/lib/erp";
import { useT } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ChatAvatar } from "./ChatList";
import { UserAvatar } from "./UserAvatar";

/**
 * Group details: title, member list with roles, rename / add / remove
 * for group admins only, leave for any member. Admins are participants
 * with role 'admin' (the creator starts as admin).
 */
export function GroupInfo({
  open,
  onOpenChange,
  conversation,
  usersById,
  myId,
  onChanged,
  onLeft,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  conversation: ChatConversation;
  usersById: Map<string, ChatUser>;
  myId: string;
  onChanged: () => void;
  onLeft: () => void;
}) {
  const { t } = useT();
  const [title, setTitle] = useState(conversation.title ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [directory, setDirectory] = useState<ChatUser[]>([]);
  const [adding, setAdding] = useState(false);
  const [addSelected, setAddSelected] = useState<Set<string>>(new Set());

  const myRole = (conversation.participants ?? []).find((p) => p.user_id === myId)?.role;
  const isAdmin = myRole === "admin";
  const myMuted = (conversation.participants ?? []).find((p) => p.user_id === myId)?.muted ?? false;
  const memberIds = new Set((conversation.participants ?? []).map((p) => p.user_id));
  const addCandidates = directory.filter((u) => !memberIds.has(u.id) && u.id !== myId);
  const avatarInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setTitle(conversation.title ?? "");
    setError(null);
    setNotice(null);
    setAdding(false);
    setAddSelected(new Set());
    if (isAdmin) {
      void fetchUserDirectory()
        .then(setDirectory)
        .catch(() => {
          // Add-members list stays empty; the member list still works.
        });
    }
  }, [open, conversation.title, isAdmin]);

  const run = async (fn: () => Promise<void>, ok: string, fail: string) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await fn();
      setNotice(ok);
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : fail);
      // Partial success (e.g. photo unlinked but stored file not
      // removed) still changed server state: refresh the list.
      onChanged();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[85dvh] flex-col sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("Group info")}</DialogTitle>
        </DialogHeader>

        {error && <p className="text-sm text-destructive">{error}</p>}
        {notice && <p className="text-sm text-emerald-600">{notice}</p>}

        <div className="flex items-center gap-3">
          <ChatAvatar
            conversation={conversation}
            myId={myId}
            usersById={usersById}
            className="h-14 w-14"
          />
          <div className="min-w-0 flex-1">
            <p className="truncate text-base font-semibold">
              {conversation.title ?? t("Group chat")}
            </p>
            <p className="text-xs text-muted-foreground">
              {(conversation.participants ?? []).length} {t("members")}
            </p>
          </div>
          {isAdmin && (
            <span className="flex flex-col gap-1">
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => avatarInputRef.current?.click()}
              >
                <ImagePlus className="mr-1 h-4 w-4" /> {t("Group photo")}
              </Button>
              {conversation.avatar_url && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  className="text-destructive hover:text-destructive"
                  onClick={() =>
                    void run(
                      () => clearGroupAvatar(conversation.id),
                      t("Group photo removed"),
                      t("Could not remove the group photo"),
                    )
                  }
                >
                  {t("Remove photo")}
                </Button>
              )}
            </span>
          )}
          <input
            ref={avatarInputRef}
            type="file"
            accept="image/*"
            className="hidden"
            aria-hidden
            tabIndex={-1}
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (!file) return;
              void run(
                async () => {
                  await uploadGroupAvatar(conversation.id, file);
                },
                t("Group photo updated"),
                t("Could not upload the group photo"),
              );
            }}
          />
        </div>

        <Button
          variant="outline"
          disabled={busy}
          onClick={() =>
            void run(
              () => setConversationMuted(conversation.id, !myMuted),
              myMuted ? t("Conversation unmuted") : t("Conversation muted"),
              t("Could not change the mute setting"),
            )
          }
        >
          {myMuted ? <Volume2 className="mr-1 h-4 w-4" /> : <VolumeX className="mr-1 h-4 w-4" />}
          {myMuted ? t("Unmute conversation") : t("Mute conversation")}
        </Button>

        {isAdmin ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void run(
                () => renameGroup(conversation.id, title),
                t("Group renamed"),
                t("Could not rename the group"),
              );
            }}
            className="flex gap-2"
          >
            <Input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={t("New group name")}
              aria-label={t("New group name")}
              maxLength={100}
              disabled={busy}
            />
            <Button type="submit" disabled={busy || title.trim().length === 0}>
              {t("Rename")}
            </Button>
          </form>
        ) : (
          <p className="text-lg font-semibold">{conversation.title ?? t("Group chat")}</p>
        )}

        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="mb-1 text-xs font-bold tracking-wide text-muted-foreground uppercase">
            {t("Members")} ({(conversation.participants ?? []).length})
          </div>
          <ul className="space-y-1">
            {(conversation.participants ?? []).map((p) => {
              const user = usersById.get(p.user_id);
              const name = user?.name ?? (p.user_id === myId ? t("You") : t("Unknown"));
              return (
                <li key={p.user_id} className="flex items-center gap-3 rounded-md px-1 py-1.5">
                  <UserAvatar
                    name={name}
                    avatarPath={user?.avatarUrl}
                    className="h-9 w-9"
                    textClassName="text-xs"
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-semibold">
                      {name}
                      {p.user_id === myId ? ` (${t("You")})` : ""}
                    </span>
                    <span className="block truncate text-xs text-muted-foreground">
                      {(user?.roles ?? []).map((r) => roleLabel[r] ?? r).join(", ")}
                      {user?.branchName ? ` · ${user.branchName}` : ""}
                    </span>
                  </span>
                  {p.role === "admin" && (
                    <span className="rounded-full bg-primary/15 px-2 py-0.5 text-[11px] font-bold text-primary">
                      {t("Admin")}
                    </span>
                  )}
                  {isAdmin && p.user_id !== myId && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        void run(
                          () => removeGroupMember(conversation.id, p.user_id),
                          t("Member removed"),
                          t("Could not remove that person from the group"),
                        )
                      }
                      aria-label={`${t("Remove")} ${name}`}
                      className="rounded-md p-1.5 text-muted-foreground hover:bg-destructive/10 hover:text-destructive disabled:opacity-40"
                    >
                      <UserMinus className="h-4 w-4" />
                    </button>
                  )}
                </li>
              );
            })}
          </ul>

          {isAdmin && (
            <div className="mt-3">
              {adding ? (
                <div>
                  <div className="max-h-48 overflow-y-auto">
                    {addCandidates.length === 0 ? (
                      <p className="py-2 text-sm text-muted-foreground">{t("No one to add")}</p>
                    ) : (
                      <ul>
                        {addCandidates.map((u) => {
                          const checked = addSelected.has(u.id);
                          return (
                            <li key={u.id}>
                              <button
                                type="button"
                                onClick={() =>
                                  setAddSelected((current) => {
                                    const next = new Set(current);
                                    if (next.has(u.id)) next.delete(u.id);
                                    else next.add(u.id);
                                    return next;
                                  })
                                }
                                aria-pressed={checked}
                                className="flex w-full items-center gap-3 rounded-md px-2 py-2 text-left hover:bg-accent"
                              >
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
                                <UserAvatar
                                  name={u.name}
                                  avatarPath={u.avatarUrl}
                                  className="h-8 w-8"
                                  textClassName="text-xs"
                                />
                                <span className="min-w-0 flex-1 truncate text-sm font-semibold">
                                  {u.name}
                                </span>
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </div>
                  <div className="mt-2 flex gap-2">
                    <Button
                      size="sm"
                      disabled={busy || addSelected.size === 0}
                      onClick={() =>
                        void run(
                          async () => {
                            await addGroupMembers(conversation.id, [...addSelected]);
                            setAdding(false);
                            setAddSelected(new Set());
                          },
                          t("Member added"),
                          t("Could not add members to the group"),
                        )
                      }
                    >
                      {t("Add members")} ({addSelected.size})
                    </Button>
                    <Button size="sm" variant="outline" onClick={() => setAdding(false)}>
                      {t("Cancel")}
                    </Button>
                  </div>
                </div>
              ) : (
                <Button size="sm" variant="outline" onClick={() => setAdding(true)} disabled={busy}>
                  <UserPlus className="mr-1 h-4 w-4" /> {t("Add members")}
                </Button>
              )}
            </div>
          )}
        </div>

        <Button
          variant="outline"
          disabled={busy}
          onClick={() => {
            if (!window.confirm(t("Leave this group?"))) return;
            void run(
              async () => {
                await leaveGroup(conversation.id);
                onOpenChange(false);
                onLeft();
              },
              t("You left the group"),
              t("Could not leave the group"),
            );
          }}
          className="text-destructive hover:text-destructive"
        >
          {t("Leave group")}
        </Button>
      </DialogContent>
    </Dialog>
  );
}
