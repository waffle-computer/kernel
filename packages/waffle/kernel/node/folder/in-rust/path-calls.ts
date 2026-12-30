/**
 * Calls with a path that has led the core in Rust into the folder. Before that, the core has refused what no file could make right: a size
 * below 0, or an address outside the memory. Where the path has come in, it has written down. When the path leaves the folder again, the
 * bridge makes the call once more from there, see `onward.rs`.
 */
import { SLOW } from "../../../abi/gate.ts"
import { writeRoom } from "../../../abi/room.ts"
import { Stat } from "../../../abi/calls.ts"
import {
  accessOfRights,
  Access,
  EEXIST,
  EFAULT,
  ENOENT,
  EROFS,
  EXDEV,
  Open,
  pickTime,
  SetTime,
} from "../../../abi/wire.ts"
import { type Room, RoomKind } from "../../../tables/disk.ts"
import { GoesOn } from "../../../core/shared-numbers.ts"
import { changeMode, changeTimes, cutAt } from "../attributes.ts"
import type { Changes } from "../changes.ts"
import { Arrived } from "../core.ts"
import type { HeldFiles } from "../files.ts"
import { directoryOf, DOTS, type Named, split, withLast } from "../last-names.ts"
import { accessOf, roomOf, statOf, textOfLink } from "../names.ts"
import { openOften, type Opening } from "../opening.ts"
import { type Inside, Left, type Paths } from "../paths.ts"
import { type Called, said, tellStat, tellText, tellWord } from "./called.ts"
import { type CoreInRust, FIRST, SECOND, SINGLE } from "./core.ts"
import type { Calls } from "./in-front.ts"

/** What the calls of all programs of a Worker use. */
export interface Folder {
  readonly core: CoreInRust
  readonly paths: Paths
  readonly held: HeldFiles
  readonly opening: Opening
  readonly changes: Changes
}
type Side = typeof SINGLE

const FOLLOW = 1
const follows = (flags: number): boolean => (flags & FOLLOW) !== 0
/** Of what a program makes without saying who may use it. */
const PRIVATE = { FILE: 0o600, DIRECTORY: 0o700 } as const
export const newRoom = (): Required<Room> => ({
  kind: RoomKind.DISK,
  blocks: 0,
  free: 0,
  available: 0,
  files: 0,
  freeFiles: 0,
  flags: 0,
})

export function pathCalls(program: Called, folder: Folder): Calls {
  return { ...looks(program, folder), ...opens(program, folder), ...changesOf(program, folder) }
}
/** Makes a call with one path in the folder, if that is where it has led. `tell` gets what comes of it. */
const onPath =
  (program: Called, { core, paths }: Folder) =>
  <Result>(inside: Inside<Result>, tell: (result: Result | number) => number): number => {
    const at = core.arrivedAt(program.begin(), SINGLE)
    if (!at) return SLOW
    const went = paths.goOn(at, inside)
    // It was unmounted in this moment, so the kernel has something else there now.
    if (went === undefined) return GoesOn.ANEW
    return went instanceof Left ? said(core.leave(SINGLE, went)) : tell(went)
  }

// Calls that change nothing

function looks(program: Called, folder: Folder): Calls {
  const { computer } = folder.paths.open
  const { core, held } = folder
  const on = onPath(program, folder)
  const stat = new Stat()
  const room = newRoom()

  const statAt = (flags: number, out: number, isWhole: boolean): number =>
    on(statOf(follows(flags), stat), (result) =>
      result < 0 ? -result : tellStat(program, out, stat, isWhole),
    )
  function readlink(to: number, bytes: number, out: number): number {
    const tell = (text: string | number): number =>
      typeof text === "number" ? said(text) : tellText(program, text, to, bytes, out)
    const at = core.wantsName ? core.arrivedAt(program.begin(), SINGLE) : undefined
    return at
      ? tell(held.shownName(at.from, at.where))
      : on<string | number>(textOfLink(computer), tell)
  }
  const roomAt = (flags: number, out: number): number =>
    on(roomOf(computer, follows(flags), room), (result) => {
      if (result < 0) return -result
      writeRoom(program.guest, out >>> 0, room)
      return 0
    })
  return {
    "wasi_snapshot_preview1.path_filestat_get": [
      "iiiii",
      (_directory: number, flags: number, _path: number, _bytes: number, out: number) =>
        statAt(flags, out, false),
    ],
    "runtime_fs.path_filestat_ext": [
      "iiiiii",
      (_directory: number, flags: number, _path: number, _bytes: number, out: number) =>
        statAt(flags, out, true),
    ],
    "runtime_fs.path_access": [
      "iiiii",
      (_directory: number, _path: number, _bytes: number, wanted: number, flags: number) =>
        on(accessOf(computer, follows(flags), wanted), said),
    ],
    "wasi_snapshot_preview1.path_readlink": [
      "iiiiii",
      (_directory: number, _path: number, _bytes: number, to: number, space: number, out: number) =>
        readlink(to, space, out),
    ],
    "runtime_fs.path_statfs": [
      "iiiiii",
      (_directory: number, flags: number, _path: number, _bytes: number, out: number) =>
        roomAt(flags, out),
    ],
  }
}

// Calls that open something

function opens(program: Called, folder: Folder): Calls {
  const { core, opening, paths } = folder
  function open(
    follow: number,
    oflags: number,
    rights: bigint,
    fdflags: number,
    mode: number,
    out: number,
  ): number {
    const at = core.arrivedAt(program.begin(), SINGLE)
    if (!at) return SLOW
    const writes = (oflags & Open.WRITE_INTENT) !== 0 ? Access.WRITE : 0
    const order = { oflags, access: accessOfRights(rights) | writes, fdflags, mode }
    const inside = opening.file(order, follows(follow))
    const went = openOften(order, () => paths.goOn(at, inside))
    if (went === undefined) return GoesOn.ANEW
    if (went instanceof Left) return said(core.leave(SINGLE, went))
    return went < 0 ? -went : tellWord(program, out, went)
  }
  return {
    "wasi_snapshot_preview1.path_open": [
      "iiiiiIxii",
      (
        _directory: number,
        follow: number,
        _path: number,
        _bytes: number,
        flags: number,
        rights: bigint,
        fdFlags: number,
        out: number,
      ) => open(follow, flags, rights, fdFlags, PRIVATE.FILE, out),
    ],
    "runtime_fs.path_open_mode": [
      "iiiiiIxiii",
      (
        _directory: number,
        follow: number,
        _path: number,
        _bytes: number,
        flags: number,
        rights: bigint,
        fdFlags: number,
        mode: number,
        out: number,
      ) => open(follow, flags, rights, fdFlags, mode, out),
    ],
    "runtime_fs.chdir": ["ii", () => onPath(program, folder)(opening.directory, said)],
  }
}

// Calls that change what a name stands for, or the file behind it

function changesOf(program: Called, folder: Folder): Calls {
  const { changes, core, paths } = folder
  const { computer } = paths.open
  const on = onPath(program, folder)

  /** Hands `use` the last name of a path, whether there is something or not. */
  function named(side: Side, at: Arrived, use: (named: Named) => number): number {
    const { above, last } = split(at.rest)
    const went = paths.goOn(new Arrived(at.where, at.from, above), directoryOf(last, use))
    if (went instanceof Left) return core.leave(side, withLast(went, last))
    return went ?? GoesOn.ANEW
  }
  function one(use: (named: Named) => number): number {
    const at = core.arrivedAt(program.begin(), SINGLE)
    return at ? said(named(SINGLE, at, use)) : SLOW
  }
  /** Linux checks the last name before comparing mounts for link, but only its parent for rename. */
  function linkFromStore({ over, name, hasSlash, mounted }: Named): number {
    if (DOTS.has(name)) return -EEXIST
    const seen = computer.lookAt(over.file, name)
    if (typeof seen !== "number") return -EEXIST
    if (seen !== -ENOENT || hasSlash) return seen
    return mounted.as.readOnly ? -EROFS : -EXDEV
  }
  function two(
    use: (from: Named, to: Named | number) => number,
    fromStore: (to: Named) => number,
  ): number {
    const slot = program.begin()
    const from = core.arrivedAt(slot, FIRST)
    const to = core.arrivedAt(slot, SECOND)
    if (from && to)
      return said(named(FIRST, from, (one) => named(SECOND, to, (other) => use(one, other))))
    if (from) return said(named(FIRST, from, (one) => use(one, -(core.wrongSecond || EXDEV))))
    return to ? said(named(SECOND, to, fromStore)) : SLOW
  }
  function symlink(text: number, bytes: number): number {
    return one((at) => {
      const to = program.guest.path(text, bytes)
      return to === undefined ? -EFAULT : changes.symlink(at, to)
    })
  }
  function setTimes(flags: number, accessed: bigint, modified: bigint, which: number): number {
    const atime = pickTime(which, SetTime.ATIME, SetTime.ATIME_NOW, accessed)
    const mtime = pickTime(which, SetTime.MTIME, SetTime.MTIME_NOW, modified)
    const follow = follows(flags)
    return on({ follow, found: (file) => changeTimes(computer, file, atime, mtime) }, said)
  }
  return {
    "wasi_snapshot_preview1.path_create_directory": [
      "iii",
      () => one((at) => changes.mkdir(at, PRIVATE.DIRECTORY)),
    ],
    "runtime_fs.path_create_directory_mode": [
      "iiii",
      (_directory: number, _path: number, _bytes: number, mode: number) =>
        one((at) => changes.mkdir(at, mode)),
    ],
    "runtime_fs.path_mkfifo": ["iiii", () => one((at) => changes.node(at))],
    "wasi_snapshot_preview1.path_symlink": ["iiiii", symlink],
    "wasi_snapshot_preview1.path_unlink_file": ["iii", () => one((at) => changes.unlink(at))],
    "wasi_snapshot_preview1.path_remove_directory": ["iii", () => one((at) => changes.rmdir(at))],
    "wasi_snapshot_preview1.path_link": [
      "iiiiiii",
      () => two((from, to) => changes.link(from, to), linkFromStore),
    ],
    "wasi_snapshot_preview1.path_rename": [
      "iiiiii",
      () =>
        two(
          (from, to) => (typeof to === "number" ? to : changes.rename(from, to)),
          () => -EXDEV,
        ),
    ],
    "runtime_fs.path_filestat_set_mode": [
      "iiiii",
      (_directory: number, _path: number, _bytes: number, flags: number, mode: number) =>
        on({ follow: follows(flags), found: (file) => changeMode(computer, file, mode) }, said),
    ],
    "wasi_snapshot_preview1.path_filestat_set_times": [
      "iiiiIIi",
      (
        _directory: number,
        flags: number,
        _path: number,
        _bytes: number,
        accessed: bigint,
        modified: bigint,
        which: number,
      ) => setTimes(flags, accessed, modified, which),
    ],
    "runtime_fs.path_truncate": [
      "iiif",
      (_directory: number, _path: number, _bytes: number, size: number) =>
        on({ follow: true, found: (file) => cutAt(computer, file, size) }, said),
    ],
  }
}
