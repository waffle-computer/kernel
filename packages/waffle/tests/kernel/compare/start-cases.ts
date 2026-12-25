/** What `posix_spawn` does for a child before its program begins. JavaScript makes these calls, and no program does. */
import { type FileAction, FileActionKind } from "../../../kernel/abi/calls.ts"
import { FdFlag, Open } from "../../../kernel/abi/wire.ts"
import { LibcOpen, MAX_FDS, Unfinished } from "../core.ts"
import { LONG } from "../world.ts"
import { type Cases, CREATE, fillFarApart, open, pipe, STRANGER } from "./case.ts"
import type { Program } from "./program.ts"

const LONGEST = 4095
const AWAY = 7
/** Preview 1's flags, as libc has them in `oflags`. */
const flags = (some: number): number => some << LibcOpen.OFLAGS_SHIFT
const MAKES = LibcOpen.WRITE | flags(Open.CREAT)
interface Wanted {
  readonly fd?: number
  readonly oflags?: number
  readonly mode?: number
}
const acts =
  (action: FileAction) =>
  ({ world: { calls }, task }: Program): unknown =>
    calls.act(task, action, new Unfinished(task.slot))
const opens = (path: string, { fd = 0, oflags = LibcOpen.READ, mode = 0o666 }: Wanted = {}) =>
  acts({ kind: FileActionKind.OPEN, fd, path, oflags, mode })
const goes = (path: string) => acts({ kind: FileActionKind.CHDIR, path })
const goesToOpen = (fd: number) => acts({ kind: FileActionKind.FCHDIR, fd })
/** The same file by a path of so many bytes. */
const pathOf = (bytes: number): string => {
  const [start, end] = ["/open/", "a"] as const
  return start + "/".repeat(bytes - start.length - end.length) + end
}

export const START_CASES: Cases = {
  "open a file for a child": { call: opens("/open/a") },
  "open a file for a child as another number": { call: opens("/open/a", { fd: AWAY }) },
  "open a file for a child in the place of another one": {
    prepare: (p) => void open(p, "/open/b"),
    call: opens("/open/a"),
  },
  "open a file for a child in the place of the last end of a pipe": {
    isInPieces: true,
    prepare: (p) => void pipe(p),
    call: opens("/open/a", { fd: 1 }),
  },
  "open a file for a child that closes with its program": {
    call: opens("/open/a", { oflags: LibcOpen.READ | LibcOpen.CLOEXEC }),
  },
  "make a file for a child, with its umask": {
    prepare: (p) => p.call("umask", 0o027),
    call: opens("/open/fresh", { oflags: MAKES }),
  },
  "make a file for a child with a type in its mode": {
    call: opens("/open/fresh", { oflags: MAKES, mode: 0o100_640 }),
  },
  "make a file for a child that is there": {
    call: opens("/open/a", { oflags: MAKES | flags(Open.EXCL) }),
  },
  "empty a file for a child and append to it": {
    call: opens("/open/a", { oflags: LibcOpen.WRITE | flags(Open.TRUNC) | FdFlag.APPEND }),
  },
  "empty a file for a child in several steps": {
    prepare: (p) => fillFarApart(p, "/open/file"),
    call: opens("/open/file", { oflags: LibcOpen.WRITE | flags(Open.TRUNC) }),
  },
  "open only the name of a file for a child": {
    call: opens("/open/a", { oflags: LibcOpen.PATH }),
  },
  "open a link for a child without following it": {
    call: opens("/homel", { oflags: LibcOpen.READ | LibcOpen.NOFOLLOW }),
  },
  "open a file for a child by a link and a path from its directory": {
    call: opens("../homel/file"),
  },
  "open a file for a child by a name that isn't ASCII": {
    prepare: (p) => void open(p, "/open/\u00c3\u00a9", CREATE),
    call: opens("/open/\u00c3\u00a9", { fd: AWAY }),
  },
  "open a file with a long name for a child": { call: opens(`/open/${LONG}`) },
  "open a file for a child by a path of 64 bytes": { call: opens(pathOf(64)) },
  "open a file for a child by a path of 65 bytes": { call: opens(pathOf(65)) },
  "open a file for a child by the longest path": { call: opens(pathOf(LONGEST)) },
  "open a file for a child by a path that is too long": { call: opens(pathOf(LONGEST + 1)) },
  "open a file for a child by a path that is much too long": { call: opens(pathOf(100_000)) },
  "open a file for a child without a path": { call: opens("") },
  "open a file for a child that isn't there": {
    prepare: (p) => void open(p, "/open/b"),
    call: opens("/open/nowhere"),
  },
  "open a file for a child that it may not read": {
    prepare: (p) => void p.as(STRANGER),
    call: opens("/home/u/group"),
  },
  "open a directory for a child": {
    call: opens("/open", { oflags: LibcOpen.READ | flags(Open.DIRECTORY) }),
  },
  "open a directory for a child to write": { call: opens("/open", { oflags: LibcOpen.WRITE }) },
  "open a file for a child as a number behind its limit": {
    call: opens("/open/a", { fd: MAX_FDS }),
  },
  "open a file for a child as a wrong number": { call: opens("/open/a", { fd: -1 }) },
  "the directory of a child": { call: goes("/home/u/pub") },
  "the directory of a child by a link and a path from its directory": { call: goes("../homel") },
  "the directory of a child by a path of 65 bytes": { call: goes(`${"/".repeat(61)}home`) },
  "the directory of a child by a path that is too long": { call: goes(pathOf(LONGEST + 1)) },
  "the directory of a child that isn't there": { call: goes("/nowhere") },
  "the directory of a child that is a file": { call: goes("/open/a") },
  "the directory of a child that it may not search": {
    prepare: (p) => void p.as(STRANGER),
    call: goes("/home/u"),
  },
  "the directory of a child that it has open": {
    prepare: (p) => void open(p, "/open"),
    call: goesToOpen(0),
  },
  "the directory of a child as an open file": {
    prepare: (p) => void open(p, "/open/a"),
    call: goesToOpen(0),
  },
  "the directory of a child as a number that isn't open": { call: goesToOpen(AWAY) },
}
