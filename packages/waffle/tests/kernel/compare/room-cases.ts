/**
 * Writes to a volume that has its own room, as the system's own files have. Its pages count only in its own row. The first row has
 * those of all other files in memory, which have a limit together. Each case looks at both rows itself, because the comparison
 * would say nothing about a mistake that both versions make.
 */
import { Open } from "../../../kernel/abi/wire.ts"
import { Making } from "../../../kernel/core/making.ts"
import {
  COLD_MAP,
  Durable,
  FIRST_VOLUME,
  Head,
  InodeField,
  MountField,
  PAGE,
  SYSTEM_PAGES,
} from "../../../kernel/tables/store.ts"
import { Errno } from "../../../kernel/tables/layout.ts"
import { hasOwnRoom, mountRow, volumesOf } from "../../../kernel/tables/mounts.ts"
import { keepInMemory } from "../world.ts"
import {
  allSaved,
  type Case,
  type Cases,
  CREATE,
  cutTo,
  fileRow,
  goTo,
  open,
  READ_WRITE,
  unlink,
} from "./case.ts"
import type { Program } from "./program.ts"

const SYSTEM = "/open/d"
const FILE = `${SYSTEM}/file`
/** Another volume in memory, whose pages count for all. */
const COMMON = "/open/e"
/** The first page of a file that isn't in its row, but on a page of the map. */
const FIRST_MAPPED = 7 * PAGE
/** So many pages a write takes that begins on the last page before that one and ends on it: with the page of the map. */
const PAGES_AT_THE_MAP = 3

/** Where the row of the system's volume begins. The calls look at it too, so it asks the tables and not the kernel, which would stop there. */
function systemRow({ world: { store } }: Program): number {
  const own = volumesOf(store).filter((volume) => hasOwnRoom(store, volume))
  if (own.length !== 1) throw new Error(`${own.length} volumes have room of their own`)
  return mountRow(own[0]!)
}
/** How many pages count in the volume's own row, and how many in the first one. */
function counted(p: Program): readonly [own: number, all: number] {
  const { store: w } = p.world
  return [w[systemRow(p) + MountField.PAGES]!, w[mountRow(FIRST_VOLUME) + MountField.PAGES]!]
}
/** What `act` answers. It fails when the volume doesn't have `more` pages afterwards, or when the first row has other ones. */
function counting(p: Program, more: number, act: () => unknown): unknown {
  const [own, all] = counted(p)
  const answer = act()
  const [ownNow, allNow] = counted(p)
  if (ownNow !== own + more)
    throw new Error(`the volume counts ${ownNow - own} pages more, not ${more}`)
  if (allNow !== all) throw new Error(`all files count ${allNow - all} pages more`)
  return answer
}
/** All other files in memory together may get so many pages more. */
function leave(p: Program, pages: number): void {
  const { store: w } = p.world
  allSaved(p)
  keepInMemory(p.world, pages)
  if (w[Head.DURABLE] !== Durable.NO) return
  const first = mountRow(FIRST_VOLUME)
  w[first + MountField.LIMIT] = w[first + MountField.PAGES]! + pages
}
/** An empty file of the system is open, and its volume may have so many `pages`. */
function systemFile(p: Program, pages = SYSTEM_PAGES): void {
  const kind = Making.MOUNT
  p.world.root.make({ kind, path: SYSTEM, mode: 0o755, pages, hasOwnRoom: true })
  open(p, FILE, CREATE)
}
/** It has pages on both sides of the first one that a page of the map names. */
function mappedFile(p: Program): void {
  systemFile(p)
  goTo(p, 0, FIRST_MAPPED - 100)
  p.write(0, 200)
  leave(p, 0)
}
/** It has two pages that only the disk has. */
function coldFile(p: Program): void {
  systemFile(p)
  cutTo(p, 0, 2 * PAGE)
  const { store: w } = p.world
  const first = fileRow(p, FILE) + InodeField.DIRECT
  w[first] = w[first + 1] = COLD_MAP
  w[systemRow(p) + MountField.PAGES]! += 2
  leave(p, 0)
}
const empty = (p: Program): unknown => open(p, FILE, { flags: Open.TRUNC, rights: READ_WRITE })
/** The call has to succeed, and the volume has `more` pages then. */
const succeeds =
  (more: number, act: (p: Program) => unknown): Case["call"] =>
  (p) => {
    const answer = counting(p, more, () => act(p))
    if (answer !== 0) throw new Error(`the answer is ${answer}`)
    return answer
  }

export const ROOM_CASES: Cases = {
  "write a system's file when all others have the pages that they may": {
    prepare: (p) => {
      systemFile(p)
      leave(p, 0)
    },
    call: succeeds(1, (p) => p.write(0, 100)),
  },
  // Rust takes the pages first. After a stop they belong to the lost Worker, until somebody gives them back.
  // `long-writes.ts` has those that find room for only a part.
  "write several pages of a system's file when all others may have one more": {
    isInPieces: true,
    prepare: (p) => {
      systemFile(p)
      leave(p, 1)
    },
    call: succeeds(3, (p) => p.write(0, 3 * PAGE)),
  },
  "write a system's file behind its first pages when all others have theirs": {
    prepare: (p) => {
      systemFile(p)
      goTo(p, 0, FIRST_MAPPED - 100)
      leave(p, 0)
    },
    call: succeeds(PAGES_AT_THE_MAP, (p) => p.write(0, 200)),
  },
  "write a system's file when all others have theirs and not all is saved": {
    prepare: (p) => {
      systemFile(p)
      leave(p, 0)
      open(p, "/open/fresh", CREATE)
    },
    call: succeeds(1, (p) => p.write(0, 100)),
  },
  "write a system's file when its volume is full": {
    prepare: (p) => {
      systemFile(p, 0)
      leave(p, 9)
    },
    call: (p) => counting(p, 0, () => p.write(0, 100)),
  },
  "empty a system's file": { prepare: mappedFile, call: succeeds(-PAGES_AT_THE_MAP, empty) },
  "remove a system's file": {
    prepare: (p) => {
      mappedFile(p)
      p.call("fd_close", 0)
    },
    call: succeeds(-PAGES_AT_THE_MAP, (p) => unlink(p, FILE)),
  },
  "empty a system's file whose pages only the disk has": {
    prepare: coldFile,
    call: succeeds(-2, empty),
  },
  "write over pages of a system's file that only the disk has": {
    prepare: coldFile,
    call: succeeds(0, (p) => p.write(0, 2 * PAGE)),
  },
  // Each call is a change of its own.
  "read system's files and let them go beside a budget that is nearly full": {
    isInPieces: true,
    prepare: (p) => {
      systemFile(p)
      p.world.root.mount(COMMON)
      open(p, `${COMMON}/file`, CREATE)
      leave(p, 1)
    },
    call: (p) => {
      const [, all] = counted(p)
      const answers = [bringAndRead(p)]
      // The one page that is left is still there, and there is no other one.
      answers.push(p.write(1, PAGE), p.write(1, PAGE))
      answers.push(
        counting(p, -2, () => empty(p)),
        p.write(1, PAGE),
        bringAndRead(p),
      )
      const [own, allNow] = counted(p)
      if (own !== 2 || allNow !== all + 1) throw new Error(`${own} pages, and ${allNow - all} more`)
      const right = [0, 0, Errno.NOSPC, 0, Errno.NOSPC, 0].join()
      if (answers.join() !== right) throw new Error(`the answers are ${answers}, not ${right}`)
      return right
    },
  },
}
/** The page puts the contents into a system's file, and a program reads them. */
function bringAndRead(p: Program): unknown {
  const brought = counting(p, 2, () => p.writeAt(0, 0, PAGE + 100))
  if (brought !== 0) return brought
  return counting(p, 0, () => p.readAt(0, 0, PAGE + 100))
}
