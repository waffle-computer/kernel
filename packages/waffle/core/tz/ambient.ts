import { lookupAmbientCanonicalId, toAsciiLower } from "./lookup.js"

/** Deterministic fallback when the host ambient timezone is absent, invalid, or unrecognized. */
export const FALLBACK_TIMEZONE = "UTC" as const

const OFFSET_PLUS = "+"
const OFFSET_MINUS = "-"
const PATH_SEPARATOR = "/"
const NUL_CHAR = "\0"
const PARENT_TRAVERSAL = ".."

export interface ResolveAmbientTimeZoneOptions {
  /** Optional seam for injecting the ambient `Intl` timezone reader in tests. */
  readonly readIntlTimeZone?: () => unknown
}

function readDefaultIntlTimeZone(): unknown {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone
  } catch {
    return undefined
  }
}

function isRejectedAmbientCandidate(candidate: string): boolean {
  if (candidate.length === 0) return true
  if (candidate.trim() !== candidate) return true
  if (candidate.startsWith(OFFSET_PLUS) || candidate.startsWith(OFFSET_MINUS)) return true
  if (candidate.startsWith(PATH_SEPARATOR) || candidate.endsWith(PATH_SEPARATOR)) return true
  if (candidate.includes(NUL_CHAR) || candidate.includes(PARENT_TRAVERSAL)) return true
  return false
}

/**
 * Normalizes an ambient ECMA-402 `Intl` timezone hint to a canonical IANA identifier.
 * Uses ASCII case-insensitive matching only for ambient hints, maps legacy aliases
 * (`US/Eastern` -> `America/New_York`, `Asia/Calcutta` -> `Asia/Kolkata`, `Etc/UTC` -> `UTC`),
 * rejects offset strings, and falls back deterministically to `"UTC"`.
 */
export function normalizeAmbientTimeZone(candidate: unknown): string {
  if (typeof candidate !== "string") return FALLBACK_TIMEZONE
  if (isRejectedAmbientCandidate(candidate)) return FALLBACK_TIMEZONE
  return lookupAmbientCanonicalId(toAsciiLower(candidate)) ?? FALLBACK_TIMEZONE
}

/**
 * Resolves the host's ambient local timezone once via ECMA-402 `Intl.DateTimeFormat`,
 * returning a valid canonical IANA identifier or `"UTC"` on unknown values or `Intl` failure.
 */
export function resolveAmbientTimeZone(options?: ResolveAmbientTimeZoneOptions): string {
  const reader = options?.readIntlTimeZone ?? readDefaultIntlTimeZone
  try {
    return normalizeAmbientTimeZone(reader())
  } catch {
    return FALLBACK_TIMEZONE
  }
}
