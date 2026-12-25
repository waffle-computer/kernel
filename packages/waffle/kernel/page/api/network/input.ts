/** What a caller says about a socket of the page. All of it is read once and checked before anything waits. */
import { isCanonicalPath } from "../../../../core/path-bytes.ts"
import { EINVAL } from "../../../../core/control/errno.ts"
import { toStore } from "../../own/files/paths.ts"
import { KernelError } from "../../own/kernel-error.ts"
import type { SocketPlace } from "../../own/network/socket-file.ts"
import type { LocalBind } from "../../types/network.ts"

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
