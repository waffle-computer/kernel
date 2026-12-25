/** Which name an open file has, when it has several. A handle says it, and `/proc/self/fd` reads it there. */
import { Open } from "../../../kernel/abi/wire.ts"
import { FOLLOW } from "../core.ts"
import { type Cases, CREATE, CWD, open, READ_WRITE, stat, unlink } from "./case.ts"
import type { Answer, Program } from "./program.ts"

const [FIRST, SECOND, MOVED, REPLACED] = ["/open/a", "/open/d/two", "/open/e/three", "/open/b"]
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
  p.fork()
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
    notInRust: true,
    prepare: opened,
    call: (p) => rename(p, SECOND, MOVED),
  },
  "rename a file that is open by two names onto another": {
    notInRust: true,
    prepare: opened,
    call: (p) => rename(p, SECOND, REPLACED),
  },
  "rename onto a name by which a file is open": {
    notInRust: true,
    prepare: opened,
    call: (p) => rename(p, REPLACED, SECOND),
  },
  "remove a name by which a file is open": {
    notInRust: true,
    prepare: opened,
    call: (p) => unlink(p, SECOND),
  },
  "give a file another name after the one it was opened by is gone": {
    notInRust: true,
    prepare: (p) => {
      opened(p)
      unlink(p, SECOND)
    },
    call: (p) => link(p, FIRST, SECOND),
  },
}
