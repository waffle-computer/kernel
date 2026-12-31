/** `struct statfs`, as programs get it. */
import { type Room, RoomKind } from "../tables/disk.ts"
import { type GuestMemory, writeU64 } from "./wire.ts"

export const STATFS_BYTES = 88
export enum Statfs {
  BLOCK_SIZE = 4,
  BLOCKS = 8,
  FREE = 16,
  AVAILABLE = 24,
  FILES = 32,
  FREE_FILES = 40,
  NAME_LENGTH = 56,
  FRAGMENT = 60,
  FLAGS = 64,
}
const STATFS_VALID = 0x20
/** What `statfs` calls each kind of file system. The first says `WAFF`, the others are Linux's. */
const MAGIC: Readonly<Record<RoomKind, number>> = {
  [RoomKind.DISK]: 0x46464157,
  [RoomKind.MEMORY]: 0x01021994,
  [RoomKind.COMPUTED]: 0x9fa0,
  [RoomKind.PIPES]: 0x50495045,
  [RoomKind.SOCKETS]: 0x534f434b,
  [RoomKind.TERMINALS]: 0x1cd1,
  [RoomKind.OTHER]: 0x09041934,
}
const BLOCK_SIZE = 4096
const LONGEST_NAME = 255

/** The caller has looked that there is room for it at `out`. */
export function writeRoom({ bytes, view }: GuestMemory, out: number, room: Required<Room>): void {
  bytes.fill(0, out, out + STATFS_BYTES)
  view.setUint32(out, MAGIC[room.kind], true)
  view.setUint32(out + Statfs.BLOCK_SIZE, BLOCK_SIZE, true)
  writeU64(view, out + Statfs.BLOCKS, room.blocks)
  writeU64(view, out + Statfs.FREE, room.free)
  writeU64(view, out + Statfs.AVAILABLE, room.available)
  writeU64(view, out + Statfs.FILES, room.files)
  writeU64(view, out + Statfs.FREE_FILES, room.freeFiles)
  view.setUint32(out + Statfs.NAME_LENGTH, LONGEST_NAME, true)
  view.setUint32(out + Statfs.FRAGMENT, BLOCK_SIZE, true)
  view.setUint32(out + Statfs.FLAGS, STATFS_VALID | room.flags, true)
}
