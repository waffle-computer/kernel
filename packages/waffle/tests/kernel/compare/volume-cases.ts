/** `statfs` and `fstatfs`: the kind of file system that a file is on, and how much room there is. */
import { Open } from "../../../kernel/abi/wire.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import { FIRST_VOLUME, Volumes } from "../core.ts"
import {
  type Cases,
  joined,
  CREATE,
  CWD,
  MEMORY,
  mountMemory,
  open,
  pipe,
  STRANGER,
  unlink,
} from "./case.ts"
import type { Answer, At, Program } from "./program.ts"

/** `struct statfs`. */
const BYTES = 88
const NOBODY_HAS = 9
const PROC = "/proc"
/** Behind the memory of the program. */
const OUTSIDE: At = { at: -8, length: BYTES }
const statfs = (p: Program, path: string, { dir = CWD, follow = 1 } = {}): Answer =>
  p.call("path_statfs", dir, follow, path, BYTES)
const fstatfs = (p: Program, fd: number): Answer => p.call("fd_statfs", fd, BYTES)
function mountProc({ world: { files, kernel } }: Program): void {
  files.makeDirs(PROC)
  const volume = new Volumes(files, kernel.core as RustCore | undefined).mount(PROC, {
    computed: true,
  })
  if (volume <= FIRST_VOLUME) throw new Error(`no volume: ${volume}`)
}
function fifo(p: Program): void {
  p.call("path_mkfifo", CWD, "/open/fifo", 0o666)
  open(p, "/open/fifo", { rights: CREATE.rights })
}

const NAMES: Cases = {
  "the room of a file": { call: (p) => statfs(p, "/etc/passwd") },
  "the room of a directory below an open one": {
    prepare: (p) => open(p, "/home"),
    call: (p) => statfs(p, "u", { dir: 0 }),
  },
  "the room after a write": {
    prepare: (p) => {
      open(p, "/open/fresh", CREATE)
      p.write(0, 10_000)
    },
    call: (p) => statfs(p, "/open/fresh"),
  },
  "the room of a volume in memory": {
    prepare: (p) => {
      mountMemory(p)
      open(p, `${MEMORY}/file`, CREATE)
      p.write(0, 5000)
    },
    call: (p) => statfs(p, MEMORY),
  },
  "the room of /proc": { prepare: mountProc, call: (p) => statfs(p, PROC) },
  "the room of a file of /proc": { prepare: mountProc, call: (p) => statfs(p, `${PROC}/uptime`) },
  "the room of an open file by its name in /proc": {
    prepare: (p) => {
      mountProc(p)
      open(p, "/etc/passwd")
    },
    call: (p) => statfs(p, `${PROC}/self/fd/0`),
  },
  "the room of a link in /proc": {
    prepare: (p) => {
      mountProc(p)
      open(p, "/etc/passwd")
    },
    call: (p) => statfs(p, `${PROC}/self/fd/0`, { follow: 0 }),
  },
  // Its name leads to an open file that no path has.
  "the room of a pipe by its name in /proc": {
    notInRust: true,
    prepare: (p) => {
      mountProc(p)
      pipe(p)
    },
    call: (p) => statfs(p, `${PROC}/self/fd/0`),
  },
  "the room of a link": { call: (p) => statfs(p, "/l1") },
  "the room of a link that leads nowhere": {
    call: (p) => [statfs(p, "/open/new"), statfs(p, "/open/new", { follow: 0 })].join(),
  },
  "the room of what is not there": {
    call: (p) =>
      [
        statfs(p, "/open/nothing"),
        statfs(p, "/etc/passwd/x"),
        statfs(p, ""),
        statfs(p, "u", { dir: NOBODY_HAS }),
      ].join(),
  },
  "the room behind a directory that nobody else may enter": {
    prepare: (p) => p.call("path_filestat_set_mode", CWD, "/home/u", 1, 0o700),
    call: (p) => statfs(p.as(STRANGER), "/home/u/file"),
  },
}

const OPEN: Cases = {
  "the room of an open file": {
    prepare: (p) => open(p, "/etc/passwd"),
    call: (p) => fstatfs(p, 0),
  },
  "the room of a file that has no name": {
    prepare: (p) => {
      open(p, "/open/a")
      unlink(p, "/open/a")
    },
    call: (p) => fstatfs(p, 0),
  },
  "the room of a file that is only a name": {
    prepare: (p) => open(p, "/l1", { flags: Open.PATH, follow: 0 }),
    call: (p) => fstatfs(p, 0),
  },
  "the room of an open file in memory": {
    prepare: (p) => {
      mountMemory(p)
      open(p, `${MEMORY}/file`, CREATE)
    },
    call: (p) => fstatfs(p, 0),
  },
  "the room of an open file of /proc": {
    prepare: (p) => {
      mountProc(p)
      open(p, `${PROC}/uptime`)
    },
    call: (p) => fstatfs(p, 0),
  },
  "the room of a device": { prepare: (p) => open(p, "/dev/null"), call: (p) => fstatfs(p, 0) },
  "the room of a pipe": { prepare: pipe, call: (p) => [fstatfs(p, 0), fstatfs(p, 1)].join() },
  "the room of a FIFO": { prepare: fifo, call: (p) => fstatfs(p, 0) },
  "the room of a terminal": {
    prepare: (p) => p.call("tty_openpt", 0),
    call: (p) => fstatfs(p, 0),
  },
  "the room of an epoll": {
    prepare: (p) => p.call("epoll_create1", 0),
    call: (p) => fstatfs(p, 0),
  },
  "the room of an eventfd": { prepare: (p) => p.call("eventfd", 0, 0), call: (p) => fstatfs(p, 0) },
  "the room of what is not open": {
    call: (p) => [fstatfs(p, NOBODY_HAS), fstatfs(p, -1), fstatfs(p, CWD)].join(),
  },
}

const WRONG: Cases = {
  "the room for a record of another size": {
    prepare: (p) => open(p, "/etc/passwd"),
    call: (p) =>
      [
        p.call("fd_statfs", 0, BYTES - 1),
        p.call("path_statfs", CWD, 1, "/etc/passwd", BYTES + 1),
        p.call("fd_statfs", NOBODY_HAS, 0),
      ].join(),
  },
  "the room for a record outside": {
    prepare: (p) => open(p, "/etc/passwd"),
    call: (p) =>
      [
        p.call("fd_statfs", 0, OUTSIDE),
        p.call("fd_statfs", NOBODY_HAS, OUTSIDE),
        p.call("path_statfs", CWD, 1, "/open/nothing", OUTSIDE),
      ].join(),
  },
}

export const VOLUME_CASES: Cases = joined(NAMES, OPEN, WRONG)
