// Bounded validation for inline base64 data:image/* attachments.

export const MAX_INLINE_IMAGE_BYTES = 4 * 1024 * 1024;
export const INLINE_IMAGE_RE = /^data:image\/(?:png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/;
export const IMAGE_DETAILS = new Set(["auto", "low", "high"]);

/**
 * Validate an inline base64 image URL and optional OpenAI `detail` flag.
 * Throws when the URL exceeds byte bounds, uses a disallowed MIME type, or has invalid encoding.
 */
export function validateInlineImageUrl(
  url,
  detail,
  {
    maxBytes = MAX_INLINE_IMAGE_BYTES,
    boundMessage = "Inline image exceeds size limit.",
    invalidMessage = "Invalid inline image.",
  } = {},
) {
  const maxEncodedChars = Math.ceil(maxBytes / 3) * 4 + 64;
  if (typeof url !== "string" || url.length > maxEncodedChars) {
    throw new Error(boundMessage);
  }
  const match = INLINE_IMAGE_RE.exec(url);
  if (
    !match ||
    match[1].length % 4 !== 0 ||
    Buffer.byteLength(match[1], "base64") > maxBytes ||
    (detail != null && !IMAGE_DETAILS.has(detail))
  ) {
    throw new Error(invalidMessage);
  }
  return { url, ...(detail != null ? { detail } : {}) };
}
