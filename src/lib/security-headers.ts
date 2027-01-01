/**
 * Security response headers for every SSR / API response.
 *
 * CSP note (staged, deliberately): TanStack Start hydrates with inline
 * <script> blocks and the UI uses inline styles, so script-src/style-src
 * still need 'unsafe-inline' today. The policy still locks down framing,
 * objects, base URI, form targets and network destinations to this app,
 * its Supabase project, Google Fonts and the Cloudflare TURN relay.
 * Tightening script-src further needs nonce support from the framework
 * and must be tested against login, chat, calls and the PWA first.
 */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  "img-src 'self' data: blob: https://*.supabase.co",
  "media-src 'self' blob: https://*.supabase.co",
  "connect-src 'self' https://*.supabase.co wss://*.supabase.co https://fonts.googleapis.com https://fonts.gstatic.com https://rtc.live.cloudflare.com",
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "frame-src 'none'",
  "frame-ancestors 'none'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ");

export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "Content-Security-Policy": CONTENT_SECURITY_POLICY,
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  // Camera/microphone/geolocation stay available to this app only:
  // barcode scanning, audio/video calls and SR visit check-in need them.
  "Permissions-Policy":
    "camera=(self), microphone=(self), geolocation=(self), payment=(), usb=(), serial=(), bluetooth=()",
  "Strict-Transport-Security": "max-age=63072000; includeSubDomains; preload",
};

/** Return a copy of the response with the security headers applied. */
export function withSecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    if (!headers.has(name)) headers.set(name, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
