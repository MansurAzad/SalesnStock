import { useEffect, useRef, useState } from "react";
import { Camera, ImagePlus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { fetchMyAvatarPath, removeMyAvatar, uploadMyAvatar } from "@/lib/avatar";
import { useT } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { UserAvatar } from "./UserAvatar";

/**
 * "আমার ছবি" — set/change/remove MY profile photo (migration 0084).
 * Only my own photo is editable here; the server enforces the same
 * (set_my_avatar + own-folder storage policies). Used from the
 * Messenger list header (all staff) and the Settings page.
 *
 * The current path is read fresh when the dialog opens, so the
 * preview is never a stale copy from another device.
 */
export function MyPhotoDialog({
  open,
  onOpenChange,
  myName,
  onChanged,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  myName: string;
  /** Called after a successful change/remove (refresh directory/me). */
  onChanged?: (() => void) | undefined;
}) {
  const { t } = useT();
  const [path, setPath] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setLoaded(false);
    void fetchMyAvatarPath()
      .then((p) => {
        setPath(p);
        setLoaded(true);
      })
      .catch((e: unknown) => {
        setError(e instanceof Error ? e.message : t("Could not load your photo"));
        setLoaded(true);
      });
  }, [open, t]);

  const pick = async (file: File) => {
    setBusy(true);
    setError(null);
    try {
      const newPath = await uploadMyAvatar(file);
      setPath(newPath);
      toast.success(t("Your photo is saved"));
      onChanged?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : t("Could not save your photo"));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!window.confirm(t("Remove your photo?"))) return;
    setBusy(true);
    setError(null);
    try {
      await removeMyAvatar();
      setPath(null);
      toast.success(t("Your photo is removed"));
      onChanged?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : t("Could not remove your photo"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>{t("My photo")}</DialogTitle>
        </DialogHeader>

        <div className="flex flex-col items-center gap-3 py-2 text-center">
          <UserAvatar
            name={myName || t("You")}
            avatarPath={path}
            className="h-28 w-28"
            textClassName="text-4xl"
          />
          <p className="text-sm text-muted-foreground">
            {t("This photo shows next to your name in chats and calls.")}
          </p>
          {error && <p className="text-sm font-semibold text-destructive">{error}</p>}
        </div>

        <div className="flex flex-col gap-2">
          <Button
            disabled={busy || !loaded}
            onClick={() => inputRef.current?.click()}
            className="w-full"
          >
            <ImagePlus className="mr-2 h-4 w-4" />
            {busy ? t("Saving…") : path ? t("Change photo") : t("Add a photo")}
          </Button>
          {path && (
            <Button
              variant="outline"
              disabled={busy || !loaded}
              onClick={() => void remove()}
              className="w-full text-destructive hover:text-destructive"
            >
              <Trash2 className="mr-2 h-4 w-4" /> {t("Remove photo")}
            </Button>
          )}
          <Button variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>
            {t("Close")}
          </Button>
        </div>

        <input
          ref={inputRef}
          type="file"
          accept="image/*"
          className="hidden"
          aria-hidden
          tabIndex={-1}
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) void pick(file);
          }}
        />
      </DialogContent>
    </Dialog>
  );
}

/**
 * Compact "আমার ছবি" row for Settings: my photo + name + change
 * button opening the same dialog.
 */
export function MyPhotoRow({
  myName,
  myAvatarPath,
  onChanged,
}: {
  myName: string;
  myAvatarPath?: string | null | undefined;
  onChanged?: (() => void) | undefined;
}) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  return (
    <div className="flex items-center gap-3">
      <UserAvatar name={myName || t("You")} avatarPath={myAvatarPath} className="h-14 w-14" />
      <div className="min-w-0 flex-1">
        <p className="truncate font-semibold">{myName}</p>
        <p className="text-sm text-muted-foreground">
          {t("This photo shows next to your name in chats and calls.")}
        </p>
      </div>
      <Button variant="outline" onClick={() => setOpen(true)}>
        <Camera className="mr-1 h-4 w-4" /> {t("My photo")}
      </Button>
      <MyPhotoDialog open={open} onOpenChange={setOpen} myName={myName} onChanged={onChanged} />
    </div>
  );
}
