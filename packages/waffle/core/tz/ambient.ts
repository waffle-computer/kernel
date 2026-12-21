import { lookupAmbientCanonicalId, toAsciiLower } from "./lookup.js"

/** Deterministic fallback when the host ambient timezone is absent, invalid, or unrecognized. */
export const FALLBACK_TIMEZONE = "UTC" as const

export interface ResolveAmbientTimeZoneOptions {
  /** Optional seam for injecting the ambient `Intl` timezone reader in tests. */
  readonly readIntlTimeZone?: () => unknown
}

function readDefaultIntlTimeZone(): unknown {
  return Intl.DateTimeFormat().resolvedOptions().timeZone
}

/**
 * Normalizes an ambient ECMA-402 `Intl` timezone hint to its ECMA-402 §6.5 primary IANA ID.
 * Uses ASCII case-insensitive matching only on ambient hints, preserves `zone.tab` primary IDs,
 * maps UTC/GMT aliases to `"UTC"`, rejects offset strings, and falls back deterministically to `"UTC"`.
 */
export function normalizeAmbientTimeZone(candidate: unknown): string {
  if (typeof candidate !== "string" || candidate.length === 0) return FALLBACK_TIMEZONE
  const lower = toAsciiLower(candidate)
  if (lower === undefined) return FALLBACK_TIMEZONE
  return lookupAmbientCanonicalId(lower) ?? FALLBACK_TIMEZONE
}

/**
 * Resolves the host's ambient local timezone once via ECMA-402 `Intl.DateTimeFormat`,
 * returning a valid primary IANA identifier or `"UTC"` on unknown values or `Intl` failure.
 */
export function resolveAmbientTimeZone(options?: ResolveAmbientTimeZoneOptions): string {
  const reader = options?.readIntlTimeZone ?? readDefaultIntlTimeZone
  try {
    return normalizeAmbientTimeZone(reader())
  } catch {
    return FALLBACK_TIMEZONE
  }
}
