/**
 * Central text sanitization and credential redaction for the whole extension.
 * Zero dependencies: every user-facing string derived from server responses,
 * config values or error messages passes through these helpers so control
 * characters can never fake lines and secrets can never be echoed.
 */

/**
 * Control characters that must never survive into a rendered string: C0
 * (including newline, tab and carriage return), DEL and the C1 block (where
 * most terminal escape sequences hide).
 */
const CONTROL_RUN_RE = /[\u0000-\u001f\u007f-\u009f]+/g;

/**
 * Sanitizes one untrusted value into a single-line string: non-strings become
 * empty, runs of control characters (C0, DEL and C1) collapse to a single
 * space, and the result is trimmed. An optional surrogate-safe cap slices to
 * `maxLength` code units and drops a dangling high surrogate so emoji pairs
 * are never split in half. Never throws.
 */
export function sanitizeText(value: unknown, maxLength?: number): string {
  if (typeof value !== "string") return "";
  let collapsed = value.replace(CONTROL_RUN_RE, " ").trim();
  if (maxLength === undefined || collapsed.length <= maxLength) return collapsed;
  let capped = collapsed.slice(0, maxLength);
  // A high surrogate at the cut point would be a dangling half pair.
  const last = capped.charCodeAt(capped.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    capped = capped.slice(0, -1);
  }
  return capped.trim();
}

/**
 * Normalizes credential candidates for redaction: trims every value, drops
 * empty and non-string entries, dedupes and sorts longest-first so a shorter
 * secret can never corrupt a longer one mid-replacement.
 */
export function normalizeSecrets(secrets: Array<string | undefined>): string[] {
  return Array.from(
    new Set(
      secrets
        .map((secret) => secret?.trim())
        .filter((secret): secret is string => Boolean(secret)),
    ),
  ).sort((a, b) => b.length - a.length);
}

/**
 * Replaces every occurrence of a known secret with `[REDACTED]`. The secret
 * list is normalized (trim, dedupe, longest-first) before replacement.
 */
export function redactSecrets(
  text: string,
  secrets: string[] | undefined,
): string {
  let result = text;
  for (const secret of normalizeSecrets(secrets ?? [])) {
    result = result.split(secret).join("[REDACTED]");
  }
  return result;
}

/**
 * Collects every secret that could appear verbatim in a message: the API key
 * plus all header values (literals or already-resolved references). Empty and
 * whitespace-only values are dropped; the result is normalized longest-first.
 */
export function collectSecrets(
  apiKey?: string,
  headers?: Record<string, string>,
): string[] {
  return normalizeSecrets([apiKey, ...Object.values(headers ?? {})]);
}