/** Which name an open file has, when it has several. A handle says it, and `/proc/self/fd` reads it there. */
import { Open } from "../../../kernel/abi/wire.ts"
import { FOLLOW } from "../../../kernel/abi/file-calls.ts"
import { childOf, type Cases, CREATE, CWD, open, READ_WRITE, stat, unlink } from "./case.ts"
import type { Answer, Program } from "./program.ts"

const [FIRST, SECOND, MOVED, REPLACED] = ["/open/a", "/open/d/two", "/open/e/three", "/open/b"]
const ROOM_FOR_ALL = 1024
const rename = (p: Program, from: string, to: string): Answer =>
  p.call("path_rename", CWD, from, CWD, to)
const link = (p: Program, from: string, to: string): Answer =>
  p.call("path_link", CWD, FOLLOW, from, CWD, to)
const twoNames = (p: Program): Answer => link(p, FIRST, SECOND)
/** By its first name once, by its second one twice, and a child has all of them too. */
function opened(p: Program): void {
  twoNames(p)
  open(p, FIRST)
  open(p, SECOND)
  open(p, SECOND, { rights: READ_WRITE })
  childOf(p)
}

export const OPENED_NAME_CASES: Cases = {
  "open a file by its second name": { prepare: twoNames, call: (p) => open(p, SECOND) },
  "open a file by its second name after a look at it": {
    prepare: (p) => {
      twoNames(p)
      stat(p, SECOND)
    },
    call: (p) => open(p, SECOND),
  },
  "open a file by its second name with O_CREAT": {
    prepare: twoNames,
    call: (p) => open(p, SECOND, CREATE),
  },
  "open the second name of a file from its directory": {
    prepare: (p) => {
      twoNames(p)
      open(p, "/open/d", { flags: Open.DIRECTORY })
    },
    call: (p) => open(p, "two", { dir: 0 }),
  },
  "rename a file that is open by two names": {
    prepare: opened,
    call: (p) => rename(p, SECOND, MOVED),
  },
  // The word of a directory is about its listing.
  "rename a file that is open by two names where a listing stands": {
    prepare: (p) => {
      opened(p)
      open(p, "/open/d", { flags: Open.DIRECTORY })
      p.call("fd_readdir", p.word(), ROOM_FOR_ALL, 0)
    },
    call: (p) => rename(p, SECOND, MOVED),
  },
  "rename a file that is open by two names onto another": {
    prepare: opened,
    call: (p) => rename(p, SECOND, REPLACED),
  },
  "rename onto a name by which a file is open": {
    prepare: opened,
    call: (p) => rename(p, REPLACED, SECOND),
  },
  "remove a name by which a file is open": {
    prepare: opened,
    call: (p) => unlink(p, SECOND),
  },
  "give a file another name after the one it was opened by is gone": {
    prepare: (p) => {
      opened(p)
      unlink(p, SECOND)
    },
    call: (p) => link(p, FIRST, SECOND),
  },
}
