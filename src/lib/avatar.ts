import type { SupabaseClient } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";

/**
 * Profile pictures (migration 0084).
 *
 * profiles.avatar_url stores a storage PATH in the private 'avatars'
 * bucket (`<user-id>/avatar/<random>.jpg`), never a URL. Display goes
 * through 1-hour signed URLs, cached per path like group avatars in
 * chat.ts. Changing a photo is own-only: the file goes into my own
 * folder (storage policy), then set_my_avatar() updates only my row
 * (the old path comes back so the old file can be removed).
 *
 * Uploads are resized/compressed on the phone first — max 512px JPEG
 * — so a camera original never travels over a slow connection and
 * the bucket stays small.
 */

// profiles.avatar_url + set_my_avatar are not in the generated
// Database type yet (migration 0084); same one-place untyped handle
// as src/lib/chat.ts. Drop after types are regenerated post-apply.
const db = supabase as unknown as SupabaseClient;

export const AVATARS_BUCKET = "avatars";
/** Longest side of a stored profile photo, in pixels. */
export const AVATAR_MAX_PX = 512;
/** Reject absurd originals before decoding them on a cheap phone. */
export const AVATAR_MAX_SOURCE_BYTES = 25 * 1024 * 1024;

// ------------------------------------------------------------------ pure
// Pure helpers — no Supabase, unit-tested in src/test/avatar.test.ts.

/** Initials for the avatar circle: first letters of the first two words. */
export function initialsFor(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  return parts
    .slice(0, 2)
    .map((p) => p[0])
    .join("")
    .toUpperCase();
}

/** A stable avatar colour picked from the name, so people are recognisable. */
const AVATAR_COLORS = [
  "bg-emerald-600",
  "bg-sky-600",
  "bg-amber-600",
  "bg-rose-600",
  "bg-violet-600",
  "bg-teal-600",
  "bg-orange-600",
  "bg-indigo-600",
];

export function avatarColorFor(name: string): string {
  let hash = 0;
  for (const ch of name) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return AVATAR_COLORS[hash % AVATAR_COLORS.length] ?? AVATAR_COLORS[0]!;
}

/** Storage path for a new photo of `userId`: `<uid>/avatar/<random>.jpg`. */
export function avatarPathFor(userId: string, randomId: string): string {
  return `${userId}/avatar/${randomId}.jpg`;
}

/** True when `path` is a photo path inside `userId`'s own avatar folder. */
export function isOwnAvatarPath(path: string | null | undefined, userId: string): boolean {
  if (!path || !userId) return false;
  return (
    path.startsWith(`${userId}/avatar/`) &&
    !path.includes("..") &&
    /\.(jpg|jpeg|png|webp)$/i.test(path)
  );
}

/**
 * Size after shrinking `width`×`height` so the longest side is at
 * most `maxPx`, keeping the aspect ratio and never upscaling.
 * Degenerate input (0/NaN) returns 1×1 so canvas code never breaks.
 */
export function resizedDimensions(
  width: number,
  height: number,
  maxPx: number = AVATAR_MAX_PX,
): { width: number; height: number } {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return { width: 1, height: 1 };
  }
  const scale = Math.min(1, maxPx / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

// ------------------------------------------------------------ signed URLs
// Bounded (oldest evicted) and cleared when the signed-in account
// changes, so a shared phone never serves the previous account's
// signed photo URLs from memory.
export const AVATAR_SIGNED_URL_CACHE_MAX = 200;
const signedUrlCache = new Map<string, { url: string; expiresAt: number }>();

export function clearAvatarSignedUrlCache(): void {
  signedUrlCache.clear();
}

/** Current cache size — diagnostics/tests only. */
export function avatarSignedUrlCacheSize(): number {
  return signedUrlCache.size;
}

let signedUrlCacheUserId: string | null | undefined;
try {
  supabase.auth.onAuthStateChange((_event, session) => {
    const userId = session?.user?.id ?? null;
    if (signedUrlCacheUserId !== undefined && signedUrlCacheUserId !== userId) {
      clearAvatarSignedUrlCache();
    }
    signedUrlCacheUserId = userId;
  });
} catch {
  // Auth listener unavailable (tests): sign-out cleanup clears too.
}

/**
 * Signed URL for a profile-photo path (1 hour, cached per path).
 * A changed photo gets a new random path, so the cache can never
 * serve the old photo for the new path — that is the cache-bust.
 */
export async function getAvatarSignedUrl(path: string): Promise<string> {
  const cached = signedUrlCache.get(path);
  if (cached && cached.expiresAt > Date.now() + 60_000) {
    signedUrlCache.delete(path);
    signedUrlCache.set(path, cached);
    return cached.url;
  }
  const { data, error } = await supabase.storage.from(AVATARS_BUCKET).createSignedUrl(path, 3600);
  if (error || !data?.signedUrl) {
    throw new Error(error?.message || "Could not load the photo");
  }
  signedUrlCache.set(path, { url: data.signedUrl, expiresAt: Date.now() + 3600_000 });
  while (signedUrlCache.size > AVATAR_SIGNED_URL_CACHE_MAX) {
    const oldest = signedUrlCache.keys().next().value;
    if (oldest === undefined) break;
    signedUrlCache.delete(oldest);
  }
  return data.signedUrl;
}

/**
 * Remove one stored avatar file, CHECKING the result (H7): storage
 * remove() resolves with { error } instead of throwing, so the old
 * `.remove(...).catch(...)` silently dropped every failure.
 * Returns the error message, or null when the file is gone.
 */
async function removeAvatarObject(path: string): Promise<string | null> {
  try {
    const { error } = await supabase.storage.from(AVATARS_BUCKET).remove([path]);
    if (error) {
      console.warn("[avatar] storage remove failed:", error.message);
      return error.message || "storage remove failed";
    }
    return null;
  } catch (e) {
    const message = e instanceof Error ? e.message : "storage remove failed";
    console.warn("[avatar] storage remove failed:", message);
    return message;
  }
}

/** Drop a cached signed URL (photo changed/removed on this device). */
export function forgetAvatarSignedUrl(path: string | null | undefined): void {
  if (path) signedUrlCache.delete(path);
}

// --------------------------------------------------------------- resizing
/**
 * Decode `file`, shrink to max 512px and re-encode as JPEG.
 * createImageBitmap with EXIF orientation where available (phone
 * photos are often stored rotated), <img> fallback elsewhere.
 * Throws a plain Bangla error for a file that is not a readable photo.
 */
export async function resizeAvatarImage(file: File): Promise<Blob> {
  if (!file || !file.type.startsWith("image/")) {
    throw new Error("একটি ছবি বেছে নিন");
  }
  if (file.size > AVATAR_MAX_SOURCE_BYTES) {
    throw new Error("ছবিটি অনেক বড় — ছোট ছবি বেছে নিন");
  }

  let source: ImageBitmap | HTMLImageElement;
  let srcWidth: number;
  let srcHeight: number;
  let objectUrl: string | null = null;
  try {
    if (typeof createImageBitmap === "function") {
      source = await createImageBitmap(file, { imageOrientation: "from-image" });
      srcWidth = source.width;
      srcHeight = source.height;
    } else {
      objectUrl = URL.createObjectURL(file);
      source = await new Promise<HTMLImageElement>((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error("decode failed"));
        img.src = objectUrl!;
      });
      srcWidth = source.naturalWidth;
      srcHeight = source.naturalHeight;
    }
  } catch {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    throw new Error("এই ছবিটি পড়া যায়নি — অন্য ছবি বেছে নিন");
  }

  try {
    const { width, height } = resizedDimensions(srcWidth, srcHeight);
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("এই ছবিটি পড়া যায়নি — অন্য ছবি বেছে নিন");
    // JPEG has no transparency: paint white first so a transparent
    // PNG does not turn black.
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(source, 0, 0, width, height);
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/jpeg", 0.85),
    );
    if (!blob || blob.size === 0) {
      throw new Error("এই ছবিটি পড়া যায়নি — অন্য ছবি বেছে নিন");
    }
    return blob;
  } finally {
    if (typeof ImageBitmap !== "undefined" && source instanceof ImageBitmap) source.close();
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  }
}

// ------------------------------------------------------------- data layer
async function requireMyId(): Promise<string> {
  const { data, error } = await supabase.auth.getUser();
  if (error || !data.user) throw new Error("আপনি সাইন ইন করা নেই — আবার সাইন ইন করুন");
  return data.user.id;
}

function randomId(): string {
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === "function") return cryptoObj.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** My current photo path (or null). */
export async function fetchMyAvatarPath(): Promise<string | null> {
  const me = await requireMyId();
  const { data, error } = await db.from("profiles").select("avatar_url").eq("id", me).maybeSingle();
  if (error) throw new Error(error.message || "ছবির তথ্য পাওয়া যায়নি");
  return (data?.avatar_url as string | null) ?? null;
}

/**
 * Set my profile photo from a picked file: resize → upload into my
 * own folder → set_my_avatar() → delete the old file (best-effort).
 * Returns the new storage path. If the bucket/RPC is not set up yet
 * (migration 0084 not applied) the error says so in plain Bangla and
 * nothing is half-saved: the profile only changes in the RPC, after
 * the upload succeeded.
 */
export async function uploadMyAvatar(file: File): Promise<string> {
  const me = await requireMyId();
  const blob = await resizeAvatarImage(file);
  const path = avatarPathFor(me, randomId());
  const { error: uploadError } = await supabase.storage
    .from(AVATARS_BUCKET)
    .upload(path, blob, { contentType: "image/jpeg", upsert: false });
  if (uploadError) {
    const message = uploadError.message ?? "";
    if (/bucket|not found|404/i.test(message)) {
      throw new Error(
        "ছবি রাখার ব্যবস্থা এখনো হয়নি — অ্যাডমিনকে avatars বাকেট তৈরি করতে বলুন (মাইগ্রেশন 0084)",
      );
    }
    throw new Error(message || "ছবি আপলোড করা যায়নি — আবার চেষ্টা করুন");
  }
  const { data: oldPath, error } = await db.rpc("set_my_avatar", { _path: path });
  if (error) {
    // Uploaded but not linked: remove the orphan, keep the old
    // photo. If even the cleanup fails, say so in the error (H7).
    const cleanupError = await removeAvatarObject(path);
    const base = error.message || "ছবি সেভ করা যায়নি — আবার চেষ্টা করুন";
    throw new Error(
      cleanupError ? `${base} (আপলোড করা ছবিটিও সরানো যায়নি: ${cleanupError})` : base,
    );
  }
  forgetAvatarSignedUrl(oldPath as string | null);
  if (oldPath && oldPath !== path) {
    // Checked + logged by removeAvatarObject. The new photo is
    // already saved, so an orphaned old file must not fail this.
    await removeAvatarObject(oldPath as string);
  }
  return path;
}

/** Remove my profile photo (initials circle comes back everywhere). */
export async function removeMyAvatar(): Promise<void> {
  await requireMyId();
  const { data: oldPath, error } = await db.rpc("set_my_avatar", { _path: null });
  if (error) throw new Error(error.message || "ছবি সরানো যায়নি — আবার চেষ্টা করুন");
  forgetAvatarSignedUrl(oldPath as string | null);
  if (oldPath) {
    // Checked + logged; the profile no longer points at the file,
    // so a cleanup failure must not report the removal as failed.
    await removeAvatarObject(oldPath as string);
  }
}
