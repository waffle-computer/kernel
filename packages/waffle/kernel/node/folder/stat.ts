/** What a program is told about a file of the folder. */
import type { Stat } from "../../abi/calls.ts"
import { FT_CHAR, FT_DIR, FT_FILE, FT_SYMLINK, FT_UNKNOWN } from "../../abi/wire.ts"
import { type Seen, Type, typeOf } from "./computer.ts"
import type { Rights } from "./rights.ts"

const FT_BLOCK = 1
const FT_SOCKET = 6
const SHOWN = new Map<number, number>([
  [Type.DIRECTORY, FT_DIR],
  [Type.FILE, FT_FILE],
  [Type.LINK, FT_SYMLINK],
  [Type.DEVICE, FT_CHAR],
  [Type.DISK, FT_BLOCK],
  [Type.SOCKET, FT_SOCKET],
])
/** Preview 1 has no number for a FIFO. */
export const shownType = (seen: Seen): number => SHOWN.get(typeOf(seen)) ?? FT_UNKNOWN

/** Without the bits that give a program the rights of the file's owner: no file of the folder does that here. */
const PERMISSIONS = 0o1777
/** What is made in a directory with this bit belongs to the group of the directory. That gives nobody any rights. */
const OF_DIRECTORY = PERMISSIONS | 0o2000
/** Devices of the computer beside that of the folder itself. The numbers of the kernel's own file systems are far below. */
const OTHER_DEVICES = 2 ** 32
/** So many bits of a number arrive whole in a program. */
const INODE_BITS = 53
const HALF = 32n
export const inodeOf = ({ ino }: Seen): number => Number(BigInt.asUintN(INODE_BITS, ino))

export interface Place {
  readonly rights: Rights
  /** The device of the folder itself. */
  readonly device: bigint
  /** The number that it has in programs. */
  readonly shownDevice: number
}
export function describe(seen: Seen, { rights, device, shownDevice }: Place, out: Stat): 0 {
  out.dev = seen.dev === device ? shownDevice : OTHER_DEVICES + Number(seen.dev)
  out.ino = inodeOf(seen)
  out.type = shownType(seen)
  out.fifo = typeOf(seen) === Type.FIFO
  out.mode = Number(seen.mode) & (out.type === FT_DIR ? OF_DIRECTORY : PERMISSIONS)
  out.nlink = Number(seen.nlink)
  out.uid = rights.uidOf(seen)
  out.gid = rights.gidOf(seen)
  out.size = Number(seen.size)
  out.blocks = Number(seen.blocks)
  out.rdev = Number(seen.rdev)
  for (const [i, ns] of [seen.atimeNs, seen.mtimeNs, seen.ctimeNs].entries()) {
    out.times[i * 2] = Number(BigInt.asIntN(32, ns))
    out.times[i * 2 + 1] = Number(ns >> HALF)
  }
  return 0
}
