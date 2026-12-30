/** Calls on files, names and descriptors. */
import { FdFlag, Open, Whence } from "../../../kernel/abi/wire.ts"
import {
  COLD_MAP,
  DiskState,
  FIRST_VOLUME,
  Head,
  InodeField,
  ModeFlag,
  MountField,
  PAGE,
  PLACES_LOST_LEAST,
} from "../../../kernel/tables/store.ts"
import { DupFlag, FOLLOW, STAT_BYTES } from "../../../kernel/abi/file-calls.ts"
import { Errno } from "../../../kernel/tables/layout.ts"
import { mountRow } from "../../../kernel/tables/mounts.ts"
import { telling } from "../core/eventful.ts"
import { keepInMemory, LONG } from "../world.ts"
import {
  childOf,
  allSaved,
  type Cases,
  close,
  CREATE,
  CWD,
  dup2,
  freezePages,
  GROUP,
  MEMORY,
  mountMemory,
  observe,
  open,
  OWNER,
  pipe,
  READ_WRITE,
  stat,
  STRANGER,
  unlink,
} from "./case.ts"
import type { Program } from "./program.ts"

const FAR = 0xffff_fff0
const NOBODY_HAS = 60
const MOST_FDS = 1024
/** The first page of a file that isn't in its row, but on a page of the map. */
const FIRST_MAPPED = 7 * PAGE
/** The first one behind a page of such pages. */
const SECOND_MAPPED = (7 + 1024) * PAGE

/** Where the row of a file begins among the words of the store. */
const rowOf = ({ world }: Program, path: string): number =>
  world.at.inode + world.rowOf(path) * InodeField.WORDS
/** A new file is open, everything is saved, and on a page without storage all files together may get so many pages more. */
function spent(p: Program, path: string, pages = 0): void {
  open(p, path, CREATE)
  allSaved(p)
  keepInMemory(p.world, pages)
}
/** A file of two pages, open for writing, that are on the disk and no more in memory. */
function onlyOnDisk(p: Program, path: string): void {
  open(p, path, { ...CREATE, mode: 0o666 })
  p.world.by.truncate(p.task, 0, 2 * PAGE)
  const { store: w } = p.world
  const first = rowOf(p, path) + InodeField.DIRECT
  w[first] = w[first + 1] = COLD_MAP
}
/** The same in memory, where the pages count. The next place on disk that is lost has to be looked at. */
function onlyOnDiskInMemory(p: Program): void {
  mountMemory(p)
  onlyOnDisk(p, `${MEMORY}/file`)
  const { store: w } = p.world
  const volume = w[rowOf(p, MEMORY) + InodeField.VOLUME]!
  for (const each of [volume, FIRST_VOLUME]) w[mountRow(each) + MountField.PAGES]! += 2
  w[Head.PLACES_LOST] = PLACES_LOST_LEAST - 2
}
function writtenInMemory(p: Program): void {
  mountMemory(p)
  open(p, `${MEMORY}/file`, { ...CREATE, mode: 0o666 })
  p.world.by.seek(p.task, 0, FIRST_MAPPED - 100, Whence.SET)
}

export const FILE_CASES: Cases = {
  "open a file": { call: (p) => open(p.as(OWNER), "/home/u/file") },
  "open a file for writing, through links": {
    call: (p) =>
      open(p.as(OWNER), "/homel/pub/../file", { rights: READ_WRITE, flags: Open.CLOEXEC }),
  },
  "open a file that is not for everybody": { call: (p) => open(p.as(STRANGER), "/home/u/file") },
  "open what is not there": { call: (p) => open(p, "/home/none") },
  "open a loop of links": { call: (p) => open(p, "/loop1") },
  "open a link and not its file": { call: (p) => open(p, "/l1", { follow: 0 }) },
  "open a directory": { call: (p) => open(p, "/etc", { flags: Open.DIRECTORY }) },
  "open a file as a directory": {
    call: (p) => open(p, "/etc/passwd", { flags: Open.DIRECTORY }),
  },
  "open below a directory": {
    prepare: (p) => open(p, "/home/u"),
    call: (p) => open(p, "pub/../file", { dir: 0 }),
  },
  "open below a file": {
    prepare: (p) => open(p, "/etc/passwd"),
    call: (p) => open(p, "x", { dir: 0 }),
  },
  "open a device": { call: (p) => open(p, "/dev/null", { rights: READ_WRITE }) },
  "open a program of the image": { call: (p) => open(p, "/bin/tool") },
  // Rust puts its bytes into the file in two changes. Until the second one the file says that they are elsewhere.
  "open a program of the image to change it": {
    isInPieces: true,
    call: (p) => open(p, "/bin/tool", { rights: READ_WRITE }),
  },
  "open a program of the image and empty it": {
    call: (p) => open(p, "/bin/tool", { rights: READ_WRITE, flags: Open.TRUNC }),
  },
  "read a program of the image": {
    prepare: (p) => open(p, "/bin/tool"),
    call: (p) => p.read(0, 100, 10_000),
  },
  "read the end of a program of the image at a place": {
    prepare: (p) => open(p, "/bin/tool"),
    call: (p) => p.readAt(0, 4900, 200),
  },
  "open a path outside of the memory": {
    call: (p) => p.call("path_open_mode", CWD, FOLLOW, { at: FAR, length: 100 }, 0, 2, 0, 0, 0),
  },
  "open with no room for the descriptor": {
    call: (p) => p.call("path_open_mode", CWD, FOLLOW, "/etc", 0, 2, 0, 0, 0, { at: FAR }),
  },
  "make a file": { call: (p) => open(p.as(OWNER), "/home/u/fresh", CREATE) },
  "make a file through a link": { call: (p) => open(p.as(OWNER), "/open/new", CREATE) },
  "make a file where only its owner may": {
    call: (p) => open(p.as(GROUP), "/home/u/fresh", CREATE),
  },
  "make a file where nobody may look": {
    call: (p) => open(p.as(OWNER), "/home/v/fresh", CREATE),
  },
  "make a file with a long name": { call: (p) => open(p.as(OWNER), `/open/${LONG}2`, CREATE) },
  "make a file that is there": {
    call: (p) => open(p, "/open/a", { ...CREATE, flags: Open.CREAT | Open.EXCL }),
  },
  "make a file where one was before": {
    prepare: (p) => {
      open(p, "/open/went", CREATE)
      close(p, 0)
      unlink(p, "/open/went")
    },
    call: (p) => open(p.as(OWNER), "/open/other", { ...CREATE, fdflags: FdFlag.APPEND }),
  },
  "empty a file": {
    call: (p) => open(p, "/home/u/file", { flags: Open.TRUNC, rights: READ_WRITE }),
  },
  "empty a file of which the disk has some pages": {
    prepare: (p) => {
      p.world.store[rowOf(p, "/home/u/file") + InodeField.CUT] = 3
    },
    call: (p) => open(p, "/home/u/file", { flags: Open.TRUNC, rights: READ_WRITE }),
  },
  "empty a file whose pages only the disk has": {
    prepare: (p) => onlyOnDisk(p, "/open/file"),
    call: (p) => open(p, "/open/file", { flags: Open.TRUNC, rights: READ_WRITE }),
  },
  "empty a file in memory whose pages only the disk has": {
    prepare: onlyOnDiskInMemory,
    call: (p) => open(p, `${MEMORY}/file`, { flags: Open.TRUNC, rights: READ_WRITE }),
  },
  "empty a file in memory with a page of the map": {
    prepare: (p) => {
      writtenInMemory(p)
      p.write(0, 200)
    },
    call: (p) => open(p, `${MEMORY}/file`, { flags: Open.TRUNC, rights: READ_WRITE }),
  },
  "look at a file": { call: (p) => stat(p.as(GROUP), "/homel/file") },
  "look at a file in vain": { call: (p) => stat(p.as(STRANGER), "/homel/file") },
  "look at a link": { call: (p) => stat(p, "/l1", 0) },
  "look with little room": {
    call: (p) => p.call("path_filestat_ext", CWD, FOLLOW, "/etc", STAT_BYTES - 8),
  },
  dup: { prepare: (p) => open(p, "/etc"), call: (p) => p.call("dup", 0) },
  "dup to a number or above": {
    prepare: (p) => open(p, "/etc"),
    call: (p) => p.call("fd_dup", 0, 5, DupFlag.CLOEXEC),
  },
  "dup what is not open": { call: (p) => p.call("dup", NOBODY_HAS) },
  "dup to a number that is too high": {
    prepare: (p) => open(p, "/etc"),
    call: (p) => dup2(p, 0, MOST_FDS),
  },
  "dup onto one that is open elsewhere": {
    prepare: (p) => {
      open(p, "/etc")
      open(p, "/open/a")
      dup2(p, 1, 2)
    },
    call: (p) => dup2(p, 0, 1),
  },
  // Here and below: the descriptor is empty first, and the row of the process says what is still to be done.
  "dup onto the last of an unlinked file": {
    isInPieces: true,
    prepare: (p) => {
      open(p, "/etc")
      open(p, "/open/a")
      unlink(p, "/open/a")
    },
    call: (p) => dup2(p, 0, 1),
  },
  "close one of two": {
    prepare: (p) => {
      open(p, "/etc")
      dup2(p, 0, 1)
    },
    call: (p) => close(p, 0),
  },
  "close the last": { prepare: (p) => open(p, "/open/a"), call: (p) => close(p, 0) },
  "close the last of an unlinked file": {
    isInPieces: true,
    prepare: (p) => {
      open(p, "/home/u/file")
      unlink(p, "/home/u/file")
    },
    call: (p) => close(p, 0),
  },
  "open a file that somebody watches": {
    prepare: (p) => observe(p, "/open"),
    call: (p) => open(telling(p), "/open/a"),
  },
  "make a file where somebody watches": {
    prepare: (p) => observe(p, "/open"),
    call: (p) => open(telling(p), "/open/more", CREATE),
  },
  "close the last of a file that somebody watches": {
    isInPieces: true,
    prepare: (p) => {
      open(p, "/open/a")
      observe(p, "/open")
    },
    call: (p) => close(telling(p), 0),
  },
  "copy a file onto the last of another that somebody watches": {
    isInPieces: true,
    prepare: (p) => {
      open(p, "/open/a")
      open(p, "/etc")
      observe(p, "/open")
    },
    call: (p) => dup2(telling(p), 1, 0),
  },
  "close the end of a pipe": {
    isInPieces: true,
    prepare: (p) => pipe(p),
    call: (p) => close(p, 1),
  },
  "close what is not open": { call: (p) => close(p, NOBODY_HAS) },
  "read a file": { prepare: (p) => open(p, "/etc/passwd"), call: (p) => p.read(0, 5000) },
  "read a file into several pieces": {
    prepare: (p) => open(p, "/home/u/file"),
    call: (p) => p.read(0, 100, 0, 3000, 5000),
  },
  "read a file that another process has too": {
    prepare: (p) => {
      open(p, "/etc/passwd")
      childOf(p)
    },
    call: (p) => p.read(0, 5000),
  },
  "read a directory": {
    prepare: (p) => open(p, "/etc"),
    call: (p) => p.read(0, 100),
  },
  "read into what is not there": {
    prepare: (p) => open(p, "/etc/passwd"),
    call: (p) => p.call("fd_read", 0, { at: FAR, length: 1 }, { at: 0 }),
  },
  "read without a place for the count": {
    prepare: (p) => open(p, "/etc/passwd"),
    call: (p) => p.call("fd_read", 0, { at: 0, length: 0 }, { at: FAR }),
  },
  // In one piece: TypeScript makes a change of each, and Rust one of all.
  "write a file": {
    prepare: (p) => open(p, "/open/a", { rights: READ_WRITE }),
    call: (p) => p.write(0, 5000),
  },
  "write behind the first pages of a file in memory": {
    prepare: writtenInMemory,
    call: (p) => p.write(0, 200),
  },
  "write a file in memory when the cache gets full": {
    prepare: (p) => {
      writtenInMemory(p)
      const { at, root, store: w } = p.world
      const isMissing = (): boolean => w[Head.PAGES_LEFT]! > at.pages / 4
      for (let i = 0; isMissing(); i++) root.put(`/open/large${i}`, new Uint8Array(PAGE))
      w[Head.DISK_IDLE] = DiskState.IDLE
    },
    call: (p) => p.write(0, 100),
  },
  // The disk Worker can keep pages of such files, but not their maps.
  "write a file in memory when the maps of such files take half of the cache": {
    prepare: (p) => {
      const { store: w, at } = p.world
      w[mountRow(FIRST_VOLUME) + MountField.LIMIT]! += at.pages
      mountMemory(p)
      for (let fd = 0; fd < at.pages / 4; fd++) {
        open(p, `${MEMORY}/${fd}`, CREATE)
        p.world.by.seek(p.task, fd, SECOND_MAPPED + PAGE, Whence.SET)
        p.write(fd, 10)
        p.world.by.truncate(p.task, fd, SECOND_MAPPED + 1)
      }
      const fd = open(p, `${MEMORY}/file`, CREATE)
      if (fd !== 0) throw new Error(`open: ${fd}`)
      p.world.by.seek(p.task, p.word(), FIRST_MAPPED, Whence.SET)
    },
    call: (p) => p.write(p.world.files.at.pages / 4, 10),
  },
  // Some stay free for what the disk Worker brings.
  "write a file when it may take no more pages": {
    prepare: (p) => {
      open(p, "/open/file", CREATE)
      while (p.write(0, PAGE) === 0) p.world.store[Head.COMMITS]!++
    },
    call: (p) => p.write(0, PAGE),
  },
  "write over pages that only the disk has": {
    prepare: (p) => onlyOnDisk(p, "/open/file"),
    call: (p) => p.write(0, 2 * PAGE),
  },
  "write over pages of a file in memory that only the disk has": {
    prepare: onlyOnDiskInMemory,
    call: (p) => p.write(0, 2 * PAGE),
  },
  // Whoever has taken many pages leaves the last ones to others, until everything is saved.
  "write a file when nearly all pages are in use, but the disk has just saved everything": {
    prepare: (p) => {
      const { root, store: w } = p.world
      open(p, "/open/file", CREATE)
      for (let i = 0; i < 5; i++) p.write(0, PAGE)
      for (let i = 0; w[Head.PAGES_LEFT]! > 14; i++) {
        w[Head.COMMITS]!++
        root.put(`/open/large${i}`, new Uint8Array(PAGE))
      }
      w[Head.COMMITS]!++
    },
    call: (p) => p.write(0, 100),
  },
  "write a file that the page made for a program": {
    prepare: (p) => {
      open(p, "/open/a", { rights: READ_WRITE })
      p.world.store[rowOf(p, "/open/a") + InodeField.MODE]! |= ModeFlag.OF_IMAGE
    },
    call: (p) => p.write(0, 5000),
  },
  // It reads the page without the lock, so the write takes another one.
  "write into a page that the disk Worker is at": {
    prepare: (p) => {
      p.write(open(p, "/open/a", { rights: READ_WRITE }) as number, 100)
      freezePages(p)
      p.world.by.seek(p.task, 0, 0, Whence.SET)
    },
    call: (p) => p.write(0, 100),
  },
  "write far behind the end of a file whose last page the disk Worker is at": {
    prepare: (p) => {
      open(p, "/open/file", CREATE)
      p.write(0, 100)
      freezePages(p)
      p.world.by.seek(p.task, 0, PAGE + 5, Whence.SET)
    },
    call: (p) => p.write(0, 100),
  },
  // It makes room for that, so TypeScript asks it.
  "write a file when the disk is full": {
    prepare: (p) => {
      open(p, "/open/a", { rights: READ_WRITE })
      const { store: w } = p.world
      w[Head.FULL] = Errno.NOSPC
      w[Head.FULL_AT] = w[Head.CHANGES]!
    },
    call: (p) => p.write(0, 100),
  },
  // On a page without storage all files together have a limit. `long-writes.ts` has those that write several pages.
  "write a new file when all files have the pages that they may": {
    prepare: (p) => spent(p, "/open/file"),
    call: (p) => p.write(0, 100),
  },
  "write a new file in memory when all files have the pages that they may": {
    prepare: (p) => {
      mountMemory(p)
      spent(p, `${MEMORY}/file`)
    },
    call: (p) => p.write(0, 100),
  },
  "write the last page that all files may have": {
    prepare: (p) => spent(p, "/open/file", 1),
    call: (p) => p.write(0, 100),
  },
  // What has changed since may have made room, so it waits until that is saved.
  "write a new file when all files have their pages and not all is saved": {
    waitsForSave: true,
    prepare: (p) => {
      open(p, "/open/file", CREATE)
      keepInMemory(p.world, 0)
    },
    call: (p) => p.write(0, 100),
  },
  "write a new file when all files have their pages and something is being saved": {
    waitsForSave: true,
    prepare: (p) => {
      spent(p, "/open/file")
      p.world.store[Head.COMMITTING] = 1
    },
    call: (p) => p.write(0, 100),
  },
  "write over a page when all files have the pages that they may": {
    prepare: (p) => {
      open(p, "/open/file", CREATE)
      p.write(0, 100)
      allSaved(p)
      keepInMemory(p.world, 0)
      p.world.by.seek(p.task, 0, 0, Whence.SET)
    },
    call: (p) => p.write(0, 200),
  },
  "write a file far behind its end when all files may have one page more": {
    prepare: (p) => {
      spent(p, "/open/file", 1)
      p.world.by.seek(p.task, 0, FIRST_MAPPED, Whence.SET)
    },
    call: (p) => p.write(0, 100),
  },
  "write a file that somebody watches": {
    prepare: (p) => {
      open(p, "/open/a", { rights: READ_WRITE })
      observe(p, "/open/a")
    },
    call: (p) => telling(p).write(0, 5000),
  },
  "write a file that is only read": {
    prepare: (p) => open(p, "/open/a"),
    call: (p) => p.write(0, 100),
  },
}
