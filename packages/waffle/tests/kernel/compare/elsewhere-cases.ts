/** Calls that lead into a directory whose files are not in the tables. Rust leaves each of them to whoever knows those files. */
import { Whence } from "../../../kernel/abi/wire.ts"
import { STAT_BYTES, Volumes } from "../core.ts"
import { FOLDER, mountOutside, openInFolder, withKind } from "../core/outside.ts"
import { type Cases, CREATE, CWD, open, stat } from "./case.ts"
import type { Answer, Program } from "./program.ts"

const ROOM = 100
withKind()

/** The directory of the caller and what is open as 0 are there, and links of `/proc` say so. */
function amongThem({ world }: Program): void {
  const { files } = world
  files.makeDirs("/proc")
  new Volumes(files).mount("/proc", { computed: true })
  const folder = mountOutside(files)
  openInFolder(world, folder)
  openInFolder(world, folder, 0)
}
const mounted = (p: Program): unknown => mountOutside(p.world.files)
const readlink = (p: Program, path: string): Answer => p.call("path_readlink", CWD, path, ROOM)

const CALLS: Cases = {
  "look at a directory whose files are elsewhere": {
    prepare: mounted,
    call: (p) => stat(p, FOLDER),
  },
  "open a file that is elsewhere, through a link": {
    prepare: mounted,
    call: (p) => open(p, "/up/../../open/d/a"),
  },
  "make a file elsewhere": {
    prepare: mounted,
    call: (p) => open(p, `${FOLDER}/new`, CREATE),
  },
  "open from the working directory, which is elsewhere": {
    prepare: amongThem,
    call: (p) => open(p, "a"),
  },
  "open from an open directory that is elsewhere": {
    prepare: amongThem,
    call: (p) => open(p, "../a", { dir: 0 }),
  },
  "look at the directory of a process, which is elsewhere": {
    prepare: amongThem,
    call: (p) => stat(p, "/proc/self/cwd"),
  },
  "read the link to a directory that is elsewhere": {
    prepare: amongThem,
    call: (p) => readlink(p, "/proc/self/cwd"),
  },
  "open below the link to an open directory that is elsewhere": {
    prepare: amongThem,
    call: (p) => open(p, "/proc/self/fd/0/a"),
  },
  "read the link to an open file that is elsewhere": {
    prepare: amongThem,
    call: (p) => readlink(p, "/proc/self/fd/0"),
  },
  "look at an open file that is elsewhere": {
    prepare: amongThem,
    call: (p) => p.call("fd_filestat_ext", 0, STAT_BYTES),
  },
  "ask for the flags of an open file that is elsewhere": {
    prepare: amongThem,
    call: (p) => p.call("fd_fdstat_get", 0),
  },
  "read a file that is elsewhere": { prepare: amongThem, call: (p) => p.read(0, 10) },
  "read at a place in a file that is elsewhere": {
    prepare: amongThem,
    call: (p) => p.readAt(0, 3, 10),
  },
  "move in a file that is elsewhere": {
    prepare: amongThem,
    call: (p) => p.call("fd_seek", 0, 3n, Whence.SET),
  },
  "list a directory that is elsewhere": {
    prepare: amongThem,
    call: (p) => p.call("fd_readdir", 0, ROOM, 0),
  },
}
export const ELSEWHERE_CASES: Cases = Object.fromEntries(
  Object.entries(CALLS).map(([name, each]) => [name, { ...each, notInRust: true }]),
)
