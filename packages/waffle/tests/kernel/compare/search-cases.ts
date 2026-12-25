/** How a start finds the file of a program, and how its Worker reads that. JavaScript makes these calls, and no program does. */
import { OpenFlag, P, type ProgramFacts, ProgramFiles, ROOT_INO, Unfinished } from "../core.ts"
import { type Cases, open, OWNER, STRANGER } from "./case.ts"
import type { Program } from "./program.ts"

const PATH = "/open/program"
/** More than the core brings in one step. */
const SIZE = 20_000
const LONGEST = 4095
const NOT_OPEN = 77

const filesOf = ({ world: { calls } }: Program): ProgramFiles => new ProgramFiles(calls)
const by = ({ task: { slot } }: Program): Unfinished => new Unfinished(slot)
const makes = (mode: number, path = PATH, uid = 0) => {
  return ({ world: { files } }: Program): void => {
    files.actFor(0, 0)
    files.putNow(
      path,
      Uint8Array.from({ length: SIZE }, (_, i) => i % 251),
      mode,
    )
    if (uid !== 0) files.chown(ROOT_INO, path, uid, uid)
  }
}
const told = (facts: ProgramFacts | number): string =>
  typeof facts === "number" ? String(facts) : Object.values(facts).join(" ")
const finds = (path: string) => (p: Program) => told(filesOf(p).find(p.task, path, by(p)))
const opens = (path: string) => (p: Program) => told(filesOf(p).open(p.task, path, by(p)))

/** Gives the file that `makes` has made another date. */
function dates({ world: { files } }: Program): void {
  const opened = files.open(ROOT_INO, PATH, OpenFlag.WRITE, 0)
  files.utimes(opened, 1000n, 1000n)
  files.close(opened)
}
/** What `prepare` has opened. Both sides give it the same number. */
let handle = 0
function hasOpen(p: Program): void {
  makes(0o755)(p)
  const facts = filesOf(p).open(p.task, PATH, by(p))
  if (typeof facts === "number") throw new Error(`no program: ${facts}`)
  handle = facts.handle
}
const reads = (from: number, length: number) => (p: Program) => {
  const into = new Uint8Array(length)
  const files = filesOf(p)
  let at = 0
  for (let n = 1; n > 0 && at < length; at += n) {
    n = files.read(p.task.slot, handle, into.subarray(at), from + at, by(p))
    if (n < 0) return n
  }
  return `${at}: ${into.join()}`
}
const now = (p: Program): string => told(filesOf(p).now(p.task.slot, handle))
/** The same file by a path of so many bytes. */
const pathOf = (bytes: number): string => PATH.replace("/", "/".repeat(bytes - PATH.length + 1))

export const SEARCH_CASES: Cases = {
  "find a program": { prepare: makes(0o755), call: finds(PATH) },
  "find a program by a link and a path from its directory": {
    prepare: makes(0o755, "/home/u/run"),
    call: finds("../homel/run"),
  },
  "find a program of the system image": { call: finds("/bin/tool") },
  "find a program by a path of 65 bytes": { prepare: makes(0o755), call: finds(pathOf(65)) },
  "find a program by the longest path": { prepare: makes(0o755), call: finds(pathOf(LONGEST)) },
  "find a program by a path that is too long": { call: finds(pathOf(LONGEST + 1)) },
  "find a program without a path": { call: finds("") },
  // `cp -p` and `tar` set the date, and nobody can set when the contents changed.
  "find a program with an old date": {
    prepare: (p) => {
      makes(0o755)(p)
      dates(p)
    },
    call: finds(PATH),
  },
  "find a program that isn't there": { call: finds("/open/nowhere") },
  "find a program by a link to itself": { call: finds("/loop1") },
  "find a program in a file": { call: finds("/open/a/program") },
  "find a file that nobody may start": { call: finds("/open/a") },
  "find a directory instead of a program": { call: finds("/open") },
  "find a device instead of a program": { call: finds("/dev/null") },
  "find a program that only others may start": { prepare: makes(0o001), call: finds(PATH) },
  "find a program that its owner may not start": {
    prepare: (p) => {
      makes(0o655, PATH, 1000)(p)
      p.as(OWNER)
    },
    call: finds(PATH),
  },
  "find a program that a stranger may not start": {
    prepare: (p) => {
      makes(0o754)(p)
      p.as(STRANGER)
    },
    call: finds(PATH),
  },
  "find a program that a stranger may start but not read": {
    prepare: (p) => {
      makes(0o711)(p)
      p.as(STRANGER)
    },
    call: finds(PATH),
  },
  "find a program in a directory that a stranger may not search": {
    prepare: (p) => {
      makes(0o755, "/home/u/run")(p)
      p.as(STRANGER)
    },
    call: finds("/home/u/run"),
  },
  "open a program": { prepare: makes(0o755), call: opens(PATH) },
  "open a program of the system image": { call: opens("/bin/tool") },
  "open a program that isn't there": { call: opens("/open/nowhere") },
  "open a program that nobody may start": { call: opens("/open/a") },
  "look at an open program": { prepare: hasOpen, call: now },
  "look at an open program that was written to": {
    prepare: (p) => {
      hasOpen(p)
      p.world.files.putNow(PATH, new Uint8Array(3), 0o755)
    },
    call: now,
  },
  "look at an open program without a name": {
    prepare: (p) => {
      hasOpen(p)
      p.world.files.unlink(ROOT_INO, PATH)
    },
    call: now,
  },
  "look at a program that isn't open": {
    prepare: () => void (handle = NOT_OPEN),
    call: now,
  },
  "read all of a program": { prepare: hasOpen, call: reads(0, SIZE) },
  "read the end of a program": { prepare: hasOpen, call: reads(SIZE - 100, 1000) },
  "read behind the end of a program": { prepare: hasOpen, call: reads(SIZE, 1000) },
  "read a program that isn't open": {
    prepare: () => void (handle = NOT_OPEN),
    call: reads(0, 10),
  },
  "keep a program for another Worker": {
    prepare: hasOpen,
    call: (p) => [filesOf(p).keep(p.task.slot, handle), p.kernel.proc(p.task.slot, P.Uses)].join(),
  },
  "keep a program after a call that was cut short": {
    prepare: (p) => {
      hasOpen(p)
      open(p, "/open/b")
      p.kernel.useFile(p.task.slot, 0)
    },
    call: (p) => [filesOf(p).keep(p.task.slot, handle), p.kernel.proc(p.task.slot, P.Uses)].join(),
  },
  "close an open program": {
    prepare: hasOpen,
    call: (p) => filesOf(p).close(p.task.slot, handle),
  },
  "close an open program without a name": {
    prepare: (p) => {
      hasOpen(p)
      p.world.files.unlink(ROOT_INO, PATH)
    },
    call: (p) => filesOf(p).close(p.task.slot, handle),
    notInRust: true,
  },
}
