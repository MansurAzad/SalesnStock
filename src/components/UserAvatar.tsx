import { useEffect, useState } from "react";
import { avatarColorFor, getAvatarSignedUrl, initialsFor } from "@/lib/avatar";

/**
 * One person's avatar everywhere (chat list, chat header, group
 * members, directory, bell, call screen): their profile photo when
 * they set one (signed URL from the private avatars bucket), else
 * the initials+colour circle. A failed photo load falls back to
 * initials — the photo is decoration, never load-bearing.
 */
export function UserAvatar({
  name,
  avatarPath,
  className,
  textClassName = "text-sm",
}: {
  name: string;
  /** profiles.avatar_url storage path, or null/undefined for initials. */
  avatarPath?: string | null | undefined;
  /** Size classes, e.g. "h-11 w-11". */
  className: string;
  textClassName?: string;
}) {
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    setUrl(null);
    if (!avatarPath) return;
    let cancelled = false;
    void getAvatarSignedUrl(avatarPath)
      .then((signed) => {
        if (!cancelled) setUrl(signed);
      })
      .catch(() => {
        // Initials circle stays; the photo is optional.
      });
    return () => {
      cancelled = true;
    };
  }, [avatarPath]);

  if (avatarPath && url) {
    return (
      <img
        src={url}
        alt={name}
        className={`${className} shrink-0 rounded-full object-cover`}
        onError={() => setUrl(null)}
      />
    );
  }
  return (
    <span
      aria-hidden
      className={`flex shrink-0 items-center justify-center rounded-full font-bold text-white ${avatarColorFor(name)} ${textClassName} ${className}`}
    >
      {initialsFor(name)}
    </span>
  );
}
