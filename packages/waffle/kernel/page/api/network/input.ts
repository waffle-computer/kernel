/** What a caller says about a socket of the page or a name. All of it is read once and checked before anything waits. */
import type { LookupRequest } from "../../../../browser/net/lookup/name-lookup.ts"
import { LookupFamily } from "../../../../browser/net/net-constants.ts"
import { type NetworkEgress, snapshotEgress } from "../../../../browser/net/outbound.ts"
import { isCanonicalPath } from "../../../../core/path-bytes.ts"
import { EINVAL } from "../../../../core/control/errno.ts"
import { toStore } from "../../own/files/paths.ts"
import { KernelError } from "../../own/kernel-error.ts"
import type { SocketPlace } from "../../own/network/socket-file.ts"
import type { LocalBind, RuntimeNetworkLookupOptions } from "../../types/network.ts"

/** As long as an address of the family Unix may be on Linux, in bytes. */
const LONGEST_NAME = 108
const MOST_PID = 0x7fff_ffff
const MOST_ID = 0xffff_ffff

const isUpTo = (most: number, value: number): boolean =>
  Number.isInteger(value) && value >= 0 && value <= most

export function socketPlace({ directory, name, credentials }: LocalBind): SocketPlace {
  const { pid, uid, gid } = credentials
  const areIds = isUpTo(MOST_PID, pid) && isUpTo(MOST_ID, uid) && isUpTo(MOST_ID, gid)
  if (!areIds) throw new KernelError(EINVAL, "wrong credentials for a socket")
  return { directory, name: nameOf(name), uid, gid }
}
/** One name in the directory, and no way out of it. */
function nameOf(name: string): string {
  const isName = !/[/\0]/.test(name) && !["", ".", ".."].includes(name) && isCanonicalPath(name)
  const inStore = isName ? toStore(name).slice(1) : ""
  if (inStore.length === 0 || inStore.length > LONGEST_NAME)
    throw new KernelError(EINVAL, "wrong name for a socket")
  return inStore
}

export interface Lookup {
  readonly request: LookupRequest
  readonly egress: NetworkEgress | undefined
  readonly signal: AbortSignal
}
const isObject = (value: unknown): boolean => typeof value === "object" && value !== null

export function lookupOf(hostname: string, options: RuntimeNetworkLookupOptions = {}): Lookup {
  if (!isObject(options)) throw new TypeError("Lookup options must be an object")
  const { family = LookupFamily.Any, hints = 0, egress, signal } = options
  if (typeof hostname !== "string" || hostname.length === 0)
    throw new TypeError("Lookup hostname must be a nonempty string")
  if (!Object.values(LookupFamily).includes(family))
    throw new TypeError("Lookup family must be 0, 4, or 6")
  if (!Number.isSafeInteger(hints) || hints < 0)
    throw new TypeError("Lookup hints must be a nonnegative integer")
  if (egress !== undefined && !isObject(egress))
    throw new TypeError("Lookup egress must be an object")
  if (signal !== undefined && !(signal instanceof AbortSignal))
    throw new TypeError("Lookup signal must be an AbortSignal")
  return {
    request: { hostname, family, hints },
    egress: egress && snapshotEgress(egress),
    signal: signal ?? new AbortController().signal,
  }
}
