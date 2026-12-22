import { decodePathBytes, encodePathBytes } from "../../core/path-bytes.js"
import type { VfsGuestClient } from "../transport/guest-client.js"
import { ProbeFlagBit, VfsOpcode } from "../transport/lane-layout.js"
import { posixToWasiErrno } from "./errno-map.js"
import type { LookupCaches } from "./lookup-caches.js"

// Asking the kernel to spell a path without its links. Both answers are cached until the
// namespace changes, and errors come back as WASI errnos.

/** The directory a path starts from: its kernel fd, and the scope its cache entries live in. */
export interface PathStart {
  readonly dirFd: number
  readonly scope: number | undefined
}

function pathKey(rooted: boolean, path: string): string {
  return `${rooted ? 1 : 0}:${path}`
}

/** The absolute path of the existing entry `path` names, as `realpath` spells it. */
export function realpathAt(
  client: VfsGuestClient,
  lookups: LookupCaches,
  { dirFd, scope }: PathStart,
  path: string,
  rooted: boolean,
  allowAbsolute: boolean,
): string | number {
  const epoch = lookups.sync()
  const cacheKey = pathKey(rooted, path)
  const hit = lookups.hit(lookups.realpath, scope, cacheKey, epoch)
  if (hit !== undefined) return hit
  const reply = client.invokeSync(
    VfsOpcode.REALPATH,
    (rooted ? ProbeFlagBit.ROOTED : 0) | (allowAbsolute ? ProbeFlagBit.ALLOW_ABSOLUTE : 0),
    BigInt(dirFd),
    0n,
    0n,
    encodePathBytes(path),
  )
  if (reply.errno !== 0) return posixToWasiErrno(reply.errno)
  const resolved = decodePathBytes(reply.payload)
  lookups.keep(lookups.realpath, scope, cacheKey, resolved, epoch)
  return resolved
}

/**
 * Where a followed path lands, spelled without links from the same start, or `ENAMETOOLONG` if no
 * single pathname reaches it. The last name may be missing.
 */
export function landingAt(
  client: VfsGuestClient,
  lookups: LookupCaches,
  { dirFd, scope }: PathStart,
  path: string,
  rooted: boolean,
): string | number {
  const epoch = lookups.sync()
  const cacheKey = pathKey(rooted, path)
  const hit = lookups.hit(lookups.landing, scope, cacheKey, epoch)
  if (hit !== undefined) return hit
  const flags = ProbeFlagBit.LANDING | (rooted ? ProbeFlagBit.ROOTED : 0)
  const wire = encodePathBytes(path)
  const reply = client.invokeSync(VfsOpcode.REALPATH, flags, BigInt(dirFd), 0n, 0n, wire)
  if (reply.errno !== 0) return posixToWasiErrno(reply.errno)
  const landing = decodePathBytes(reply.payload)
  if (lookups.cacheable(reply)) {
    lookups.keep(lookups.landing, scope, cacheKey, landing, reply.replyEpoch)
  }
  return landing
}
