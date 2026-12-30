/** Where a process works. What a relative path names afterwards tells whether it went there. */
import { Open } from "../../../kernel/abi/wire.ts"
import { FOLLOW } from "../../../kernel/abi/file-calls.ts"
import { OTHER } from "../world.ts"
import {
  as,
  type Cases,
  close,
  CWD,
  GROUP,
  mountMemory,
  MEMORY,
  open,
  OWNER,
  pipe,
  stat,
  STRANGER,
  thread,
} from "./case.ts"
import type { Answer, Program } from "./program.ts"

const HOME = "/home/u"
const GONE = "/open/gone"
const chdir = (p: Program, path: string): Answer => p.call("chdir", path)
const fchdir = (p: Program, fd: number): Answer => p.call("fchdir", fd)
const mkdir = (p: Program, path: string): Answer =>
  p.call("path_create_directory_mode", CWD, path, 0o755)
const rmdir = (p: Program, path: string): Answer => p.call("path_remove_directory", CWD, path)
/** Then looks for a file of the owner's home. */
const goAndLook = (p: Program, path: string): string =>
  [chdir(p, path), stat(p, "file"), stat(p, "..")].join()

export const FOLDER_CASES: Cases = {
  "work in a directory": { call: (p) => goAndLook(p.as(OWNER), HOME) },
  "work in a directory through a link": { call: (p) => goAndLook(p.as(OWNER), "/homel") },
  "work further down": {
    prepare: (p) => chdir(p, "/home"),
    call: (p) => goAndLook(p, "u/pub/.."),
  },
  "work further up": { prepare: (p) => chdir(p, HOME), call: (p) => goAndLook(p, "../u/./") },
  "work where one works already": {
    prepare: (p) => chdir(p, HOME),
    call: (p) => goAndLook(p, "."),
  },
  "work in the root": { prepare: (p) => chdir(p, HOME), call: (p) => goAndLook(p, "/") },
  "work with a long path": { call: (p) => goAndLook(p, `/home/${"./".repeat(80)}u`) },
  "work somewhere else than a child": {
    prepare: (p) => {
      chdir(p, "/open")
      const child = p.fork(OTHER)
      if (typeof child === "number") throw new Error(`no child: ${child}`)
    },
    call: (p) => goAndLook(p, HOME),
  },
  "work in a directory, all threads": {
    prepare: (p) => thread(p),
    call: (p) => goAndLook(p, HOME),
  },
  "work in a file": { call: (p) => goAndLook(p, "/open/a") },
  "work in nothing": { call: (p) => goAndLook(p, "/open/none") },
  "work without a name": { call: (p) => goAndLook(p, "") },
  "work in a loop of links": { call: (p) => goAndLook(p, "/loop1") },
  "work where one may only search": {
    prepare: (p) => p.call("path_filestat_set_mode", CWD, HOME, FOLLOW, 0o711),
    call: (p) => goAndLook(p.as(STRANGER), HOME),
  },
  "work where one may not search": {
    prepare: (p) => p.call("path_filestat_set_mode", CWD, HOME, FOLLOW, 0o700),
    call: (p) => goAndLook(p.as(GROUP), HOME),
  },
  "work in memory": {
    prepare: mountMemory,
    call: (p) => [chdir(p, MEMORY), stat(p, "..")].join(),
  },
  // The directory goes with the last one that works there, and TypeScript frees it.
  "work no longer where nothing is": {
    prepare: (p) => {
      mkdir(p, GONE)
      chdir(p, GONE)
      rmdir(p, GONE)
    },
    call: (p) => goAndLook(p, HOME),
  },
  "work on where nothing is": {
    prepare: (p) => {
      mkdir(p, GONE)
      open(p, GONE, { flags: Open.DIRECTORY })
      chdir(p, GONE)
      rmdir(p, GONE)
    },
    call: (p) => [chdir(p, "."), chdir(p, "..")].join(),
  },
  "work in an open directory": {
    prepare: (p) => open(p, HOME, { flags: Open.DIRECTORY }),
    call: (p) => [fchdir(p, 0), close(p, 0), stat(p, "file")].join(),
  },
  "work in a directory of which only the name is open": {
    prepare: (p) => open(p, HOME, { flags: Open.DIRECTORY | Open.PATH }),
    call: (p) => [fchdir(p, 0), stat(p, "file")].join(),
  },
  "work in an open directory that one may not search": {
    prepare: (p) => {
      p.call("path_filestat_set_mode", CWD, HOME, FOLLOW, 0o744)
      as(p, STRANGER, () => open(p, HOME, { flags: Open.DIRECTORY }))
    },
    call: (p) => fchdir(p.as(STRANGER), 0),
  },
  "work in an open file": { prepare: (p) => open(p, "/open/a"), call: (p) => fchdir(p, 0) },
  "work in a pipe": { prepare: (p) => pipe(p), call: (p) => fchdir(p, 0) },
  "work in what is not open": { call: (p) => [fchdir(p, 40), fchdir(p, -1)].join() },
}
