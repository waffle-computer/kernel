import { EACCES, EPERM } from "../../core/control/errno.ts"
import { ProcessError } from "../types.js"
import type { TtyCaller } from "./caller.js"
import { TTY_GROUP_ID, TtyOpenFlag } from "./table.js"

/** The superuser, whom devpts permission checks never refuse. */
const ROOT_UID = 0
/** The mode bits `chmod` keeps: permissions plus set-user-id, set-group-id and sticky. */
const SLAVE_MODE_MASK = 0o7777
const S_ISGID = 0o2000
const OWNER_SHIFT = 6
const GROUP_SHIFT = 3
const PERMISSION_BITS = 0o7
const READ_PERMISSION = 0o4
const WRITE_PERMISSION = 0o2

/** A new slave's mode, as Linux distributions mount devpts with `mode=620`. */
export const SLAVE_INITIAL_MODE = 0o620

/** Ownership and mode of one PTY slave, owned by the terminal controller. */
export interface TtySlaveOwnership {
  readonly uid: number
  readonly mode: number
}

function inTtyGroup(caller: TtyCaller): boolean {
  return caller.gid === TTY_GROUP_ID || caller.groups?.includes(TTY_GROUP_ID) === true
}

/** Refuse a slave open the slave's mode does not grant, as the VFS does before devpts sees it. */
export function checkSlaveAccess(caller: TtyCaller, slave: TtySlaveOwnership, flags: number): void {
  if (caller.uid === ROOT_UID) return
  const rdonly = (flags & TtyOpenFlag.RDONLY) !== 0
  const wronly = (flags & TtyOpenFlag.WRONLY) !== 0
  const wantRead = !wronly || rdonly
  const wantWrite = !rdonly || wronly
  let shift = 0
  if (caller.uid === slave.uid) shift = OWNER_SHIFT
  else if (inTtyGroup(caller)) shift = GROUP_SHIFT
  const granted = (slave.mode >>> shift) & PERMISSION_BITS
  const requested = (wantRead ? READ_PERMISSION : 0) | (wantWrite ? WRITE_PERMISSION : 0)
  if ((granted & requested) !== requested) throw new ProcessError(EACCES, "permission denied")
}

/**
 * The mode a `chmod` of a slave leaves. Only the slave's owner or root may change it, and a caller
 * outside the tty group cannot set set-group-id, as Linux's `setattr_prepare` drops it.
 */
export function nextSlaveMode(caller: TtyCaller, slave: TtySlaveOwnership, mode: number): number {
  if (caller.uid !== ROOT_UID && caller.uid !== slave.uid) {
    throw new ProcessError(EPERM, "only the PTY slave's owner may change its mode")
  }
  const next = mode & SLAVE_MODE_MASK
  if (caller.uid === ROOT_UID || inTtyGroup(caller)) return next
  return next & ~S_ISGID
}
