/**
 * Whose files a program sees in the folder, and what it may do with them. The computer decides that for the user who has started this
 * process, and that user's files belong to the mount's owner. For any other user of the program's system nobody on the computer can
 * decide, nor when this process is the computer's root. Then the bits in the files' modes do.
 */
import { EACCES, EPERM } from "../../abi/wire.ts"
import { type Seen, Type, typeOf } from "./computer.ts"

/** Whoever makes a call, by the numbers of the program's system. */
export interface Caller {
  readonly uid: number
  readonly gid: number
}
/** What somebody wants to do, as in a mode and in `access`. */
export const May = { READ: 4, WRITE: 2, RUN: 1, SEARCH: 1 } as const
const ROOT = 0
/** Everybody whom the program's system doesn't know. */
const NOBODY = 65534
const OWNER_SHIFT = 6
const GROUP_SHIFT = 3
const RUN_BY_ANYBODY = 0o111
/** In such a directory, as `/tmp` is one, a file's name can only be taken away by who owns the file or the directory. */
const ONLY_BY_OWNER = 0o1000

export class Rights {
  private readonly uid = process.getuid!()
  private readonly gid = process.getgid!()
  constructor(private readonly owner: Caller) {}

  uidOf({ uid }: Seen): number {
    return shownAs(Number(uid), this.uid, this.owner.uid)
  }
  gidOf({ gid }: Seen): number {
    return shownAs(Number(gid), this.gid, this.owner.gid)
  }
  /** Whether the computer's own checks say what this caller may do. Otherwise `may` has to be asked first. */
  areComputers({ uid, gid }: Caller): boolean {
    return this.uid !== ROOT && uid === this.owner.uid && gid === this.owner.gid
  }
  /** False when the computer doesn't get to decide. */
  may(seen: Seen, caller: Caller, wanted: number): boolean {
    const mode = Number(seen.mode)
    if (caller.uid === ROOT) {
      const runs = (wanted & May.RUN) !== 0 && typeOf(seen) !== Type.DIRECTORY
      return !runs || (mode & RUN_BY_ANYBODY) !== 0
    }
    if (this.areComputers(caller)) return true
    return ((mode >> this.shiftFor(seen, caller)) & wanted) === wanted
  }
  /** Whether the caller may change what only a file's owner may: its mode, its dates, and its name in a directory that asks for that. */
  owns(seen: Seen, caller: Caller): boolean {
    return caller.uid === ROOT || this.areComputers(caller) || this.uidOf(seen) === caller.uid
  }
  /** 0 when this caller may give a file a name in the directory `over`. */
  refusesNew(over: Seen, caller: Caller): number {
    return this.may(over, caller, May.WRITE | May.SEARCH) ? 0 : -EACCES
  }
  /** 0 when this caller may take away the name that `seen` has in the directory `over`, or give it to another file. */
  refusesRemoval(over: Seen, seen: Seen, caller: Caller): number {
    const errno = this.refusesNew(over, caller)
    if (errno !== 0) return errno
    const isTheirs = (Number(over.mode) & ONLY_BY_OWNER) !== 0
    return isTheirs && ![over, seen].some((file) => this.owns(file, caller)) ? -EPERM : 0
  }
  private shiftFor(seen: Seen, { uid, gid }: Caller): number {
    if (this.uidOf(seen) === uid) return OWNER_SHIFT
    return this.gidOf(seen) === gid ? GROUP_SHIFT : 0
  }
}
function shownAs(id: number, own: number, owner: number): number {
  if (id === own) return owner
  return id === ROOT ? ROOT : NOBODY
}
