/** Calls that change names. */
import { PAGE } from "../../../kernel/tables/store.ts"
import { telling } from "../core/eventful.ts"
import { LONG } from "../world.ts"
import {
  as,
  type Cases,
  close,
  CREATE,
  CWD,
  fillFarApart,
  freezePages,
  GROUP,
  MEMORY,
  mountMemory,
  observe,
  open,
  OWNER,
  READ_WRITE,
  ROOT,
  STRANGER,
  unlink,
} from "./case.ts"
import type { Answer, Program } from "./program.ts"

/** Why Linux answers otherwise. */
const MOUNTED = "each device is a mount in the check"

const mkdir = (p: Program, path: string, mode = 0o755, dir: number = CWD): Answer =>
  p.call("path_create_directory_mode", dir, path, mode)
const rmdir = (p: Program, path: string): Answer => p.call("path_remove_directory", CWD, path)
const symlink = (p: Program, text: string, path: string): Answer =>
  p.call("path_symlink", text, CWD, path)
const link = (p: Program, from: string, to: string, flags = 0): Answer =>
  p.call("path_link", CWD, flags, from, CWD, to)
const rename = (p: Program, from: string, to: string): Answer =>
  p.call("path_rename", CWD, from, CWD, to)
/** More than what goes in registers, and a name at its end. */
const winding = (directory: string, name: string): string => `${directory}${"./".repeat(70)}${name}`
const [LONGEST, TOO_LONG] = ["n".repeat(255), "n".repeat(256)] as const
const LONGEST_PATH = 4095
const FAR = 0xffff_fff0

/** The caller has a directory open that nobody names any more. */
function workInRemoved(p: Program): void {
  mkdir(p, "/open/gone", 0o777)
  open(p, "/open/gone")
  rmdir(p, "/open/gone")
}
/** A file in memory has a page of its own, and somebody counts it. */
function fileInMemory(p: Program): void {
  mountMemory(p)
  open(p, `${MEMORY}/file`, { ...CREATE, mode: 0o666 })
  p.write(0, 3 * PAGE)
  close(p, 0)
}
/** Names, links and texts there take rows, and somebody counts these too. */
function namesInMemory(p: Program): void {
  fileInMemory(p)
  link(p, `${MEMORY}/file`, `${MEMORY}/${LONG}`)
  symlink(p, winding("/open/", "a"), `${MEMORY}/link`)
}
/** The caller watches a directory, and a file in it that also has another name. */
function watched(p: Program): void {
  link(p, "/open/a", "/open/other")
  for (const path of ["/open", "/open/a"]) observe(p, path)
}

export const NAME_CASES: Cases = {
  // ---- mkdir ----
  "make a directory": { call: (p) => mkdir(p.as(OWNER), "/home/u/more", 0o7777) },
  "make a directory for nobody else": {
    call: (p) => p.call("path_create_directory", CWD, "/open/more"),
  },
  "make a directory with slashes behind its name": { call: (p) => mkdir(p, "/open//more//") },
  "make a directory below another that is open": {
    prepare: (p) => open(p, "/home/u"),
    call: (p) => mkdir(p, "pub/../more", 0o755, 0),
  },
  "make a directory with the longest name": { call: (p) => mkdir(p, `/open/${LONGEST}`) },
  "make a directory with a name that is too long": { call: (p) => mkdir(p, `/open/${TOO_LONG}`) },
  "make a directory with a zero in its name": { call: (p) => mkdir(p, "/open/a\0b") },
  "make a directory that is there": { call: (p) => mkdir(p, "/open/d") },
  "make a directory where a link leads nowhere": { call: (p) => mkdir(p, "/open/new") },
  "make a directory that is called a dot": { call: (p) => mkdir(p, "/open/.") },
  "make the root": { call: (p) => mkdir(p, "/") },
  "make a directory without a name": { call: (p) => mkdir(p, "") },
  "make a directory below a file": { call: (p) => mkdir(p, "/open/a/more") },
  "make a directory below nothing": { call: (p) => mkdir(p, "/open/none/more") },
  "make a directory where only its owner may": { call: (p) => mkdir(p.as(GROUP), "/home/u/more") },
  "make a directory where nobody may look": { call: (p) => mkdir(p.as(OWNER), "/home/v/more") },
  "make a directory in a removed one": {
    prepare: workInRemoved,
    call: (p) => mkdir(p, "more", 0o755, 0),
  },
  "make a directory with a long name in memory": {
    prepare: mountMemory,
    call: (p) => mkdir(p, `${MEMORY}/${LONG}`),
  },
  "make a directory in memory": { prepare: mountMemory, call: (p) => mkdir(p, `${MEMORY}/more`) },
  "make a directory outside of the memory": {
    call: (p) => p.call("path_create_directory_mode", CWD, { at: 0xffff_fff0, length: 9 }, 0o755),
  },
  "make a directory that somebody watches": {
    prepare: watched,
    call: (p) => mkdir(telling(p), "/open/more"),
  },

  // ---- symlink ----
  "make a link": { call: (p) => symlink(p.as(OWNER), "../a", "/open/link") },
  "make a link with a long text": { call: (p) => symlink(p, `${LONG}${LONG}x`, "/open/link") },
  "make a link with the longest text": {
    call: (p) => symlink(p, "t".repeat(LONGEST_PATH), winding("/open/", "link")),
  },
  "make a link with a text that is too long": {
    call: (p) => symlink(p, "t".repeat(LONGEST_PATH + 1), "/open/link"),
  },
  "make a link with a text outside the memory": {
    call: (p) => p.call("path_symlink", { at: FAR, length: 100 }, CWD, "/open/link"),
  },
  "make a link without a text": { call: (p) => symlink(p, "", "/open/link") },
  "make a link where a file is": { call: (p) => symlink(p, "b", "/open/a") },
  // A slash asks for a directory, and no link is one.
  "make a link with a slash behind its name": { call: (p) => symlink(p, "b", "/open/more/") },
  "make a link with a slash where a file is": { call: (p) => symlink(p, "b", "/open/a/") },
  "make a link where one leads nowhere": { call: (p) => symlink(p, "b", "/open/new") },
  "make a link where only root may": { call: (p) => symlink(p.as(OWNER), "b", "/etc/link") },
  "make a link behind a link with a long text": {
    prepare: (p) => symlink(p, winding("/open/", "d"), "/open/long"),
    call: (p) => symlink(p, winding("/home/", "u"), "/open/long/link"),
  },

  // ---- link ----
  "give a file another name": {
    call: (p) => link(p.as(OWNER), "/homel/pub/../file", `/open/${LONG}2`),
  },
  "give a file another name that somebody may only read": {
    call: (p) => link(p.as(STRANGER), "/etc/passwd", "/open/c"),
  },
  "give a file that somebody watches another name": {
    prepare: watched,
    call: (p) => link(telling(p), "/open/a", "/open/d/a"),
  },
  "give a link another name": { call: (p) => link(p, "/l1", "/open/l1") },
  "give a device another name": {
    unlikeLinux: MOUNTED,
    call: (p) => link(p, "/dev/null", "/dev/zero"),
  },
  "give a file another name in an empty directory": {
    call: (p) => link(p, "/open/a", "/open/e/a"),
  },
  "give a directory another name": { call: (p) => link(p, "/open/d", "/open/dd") },
  "give nothing another name": { call: (p) => link(p, "/open/none", "/open/c") },
  "give a file a name that is taken": { call: (p) => link(p, "/open/a", "/open/b") },
  "give a file a name on another volume": {
    prepare: mountMemory,
    call: (p) => link(p, "/open/a", `${MEMORY}/a`),
  },
  "give a file a name with a slash behind it": { call: (p) => link(p, "/open/a", "/open/c/") },
  "give a file a taken name with a slash": { call: (p) => link(p, "/open/a", "/open/b/") },
  "give a file a name where only root may": { call: (p) => link(p.as(OWNER), "/open/a", "/etc/a") },
  "give a file a name in a removed directory": {
    prepare: workInRemoved,
    call: (p) => p.call("path_link", CWD, 0, "/open/a", 0, "a"),
  },
  "give a file another name, with long paths": {
    call: (p) => link(p, winding("/home/u/", "file"), winding("/open/", "c")),
  },
  "give a file another name, both behind links with long texts": {
    prepare: (p) => {
      symlink(p, winding("/home/", "u"), "/open/one")
      symlink(p, winding("/open/", "d"), "/open/two")
    },
    call: (p) => link(p, "/open/one/pub/../file", winding("/open/two/", "c")),
  },
  "give a file another name, both without a path": { call: (p) => link(p, "", "") },

  // ---- rename ----
  "rename a file": { call: (p) => rename(p.as(OWNER), "/home/u/file", `/open/${LONG}2`) },
  "rename a file onto another": { call: (p) => rename(p, "/open/a", "/open/b") },
  "rename a file onto one that somebody has open": {
    prepare: (p) => open(p, "/open/b"),
    call: (p) => rename(p, "/open/a", "/open/b"),
  },
  "rename a file that somebody watches onto another": {
    prepare: watched,
    call: (p) => rename(telling(p), "/open/a", "/open/b"),
  },
  "rename a file onto itself": { call: (p) => rename(p, "/open/a", "/open/./a") },
  "rename a file onto its other name": {
    prepare: (p) => link(p, "/open/a", "/open/c"),
    call: (p) => rename(p, "/open/a", "/open/c"),
  },
  "rename a link": { call: (p) => rename(p, "/l1", "/open/new") },
  "rename a directory in its directory": { call: (p) => rename(p, "/open/d", "/open/dd") },
  "rename a directory into another": { call: (p) => rename(p, "/home/v", "/open/d/v") },
  "rename a directory onto an empty one": { call: (p) => rename(p, "/home", "/open/d") },
  "rename a directory onto a full one": { call: (p) => rename(p, "/open/d", "/home") },
  "rename a directory onto a file": { call: (p) => rename(p, "/open/d", "/open/a") },
  "rename a file onto a directory": { call: (p) => rename(p, "/open/a", "/open/d") },
  "rename a directory into itself": { call: (p) => rename(p, "/home", "/home/u/pub/home") },
  "rename a directory to what is in it": { call: (p) => rename(p, "/open/d", "/open/d/x") },
  "rename nothing": { call: (p) => rename(p, "/open/none", "/open/c") },
  "rename dots": { call: (p) => rename(p, "/open/d/.", "/open/c") },
  "rename a file to dots": { call: (p) => rename(p, "/open/a", "/open/d/..") },
  "rename what isn't there to dots": { call: (p) => rename(p, "/open/none", "/") },
  "rename to a name that is too long": { call: (p) => rename(p, "/open/a", `/open/${TOO_LONG}`) },
  "rename to a name with a zero": { call: (p) => rename(p, "/open/a", "/open/a\0") },
  "rename where only the owner may": {
    call: (p) => rename(p.as(GROUP), "/home/u/file", "/open/f"),
  },
  "rename to where only root may": { call: (p) => rename(p.as(OWNER), "/open/a", "/etc/a") },
  "rename into a removed directory": {
    prepare: workInRemoved,
    call: (p) => p.call("path_rename", CWD, "/open/a", 0, "a"),
  },
  "rename to another volume": {
    prepare: mountMemory,
    call: (p) => rename(p, "/open/a", `${MEMORY}/a`),
  },
  "rename where a volume is": { prepare: mountMemory, call: (p) => rename(p, MEMORY, "/open/dd") },
  "rename onto a volume": { prepare: mountMemory, call: (p) => rename(p, "/open/e", MEMORY) },
  "rename within a volume in memory": {
    prepare: (p) => {
      fileInMemory(p)
      open(p, `${MEMORY}/other`, CREATE)
      p.write(0, 100)
      close(p, 0)
    },
    call: (p) => rename(p, `${MEMORY}/other`, `${MEMORY}/file`),
  },
  "rename to a longer name in memory": {
    prepare: namesInMemory,
    call: (p) => rename(p, `${MEMORY}/file`, `${MEMORY}/${LONG}2`),
  },
  "rename onto a longer name in memory": {
    prepare: (p) => {
      namesInMemory(p)
      unlink(p, `${MEMORY}/file`)
    },
    call: (p) => rename(p, `${MEMORY}/link`, `${MEMORY}/${LONG}`),
  },
  "link, link with a text and remove both in memory": {
    prepare: namesInMemory,
    call: (p) =>
      [
        link(p, `${MEMORY}/${LONG}`, `${MEMORY}/${LONG}2`),
        symlink(p, winding("/open/", "b"), `${MEMORY}/${LONG}3`),
        unlink(p, `${MEMORY}/${LONG}2`),
        unlink(p, `${MEMORY}/link`),
      ].join(),
  },
  "rename with long paths": {
    call: (p) => rename(p, winding("/open/", "a"), winding("/home/u/", "a")),
  },
  "rename below two directories that are open": {
    prepare: (p) => {
      open(p, "/open")
      open(p, "/home/u")
    },
    call: (p) => p.call("path_rename", 0, "a", 1, "pub/a"),
  },
  "rename the first, the last and one between": {
    call: (p) =>
      [`/open/${LONG}`, "/open/d", "/open/self"]
        .map((path, i) => rename(p, path, `/open/e/${i}`))
        .join(),
  },

  // ---- unlink ----
  "remove a file": { call: (p) => unlink(p.as(OWNER), "/home/u/file") },
  "remove a link": { call: (p) => unlink(p, "/homel") },
  "remove a link with a long text": {
    prepare: (p) => symlink(p, "t".repeat(LONGEST_PATH), "/open/link"),
    call: (p) => unlink(p, "/open/link"),
  },
  "remove a device": { unlikeLinux: MOUNTED, call: (p) => unlink(p, "/dev/null") },
  "remove a program of the image": { call: (p) => unlink(p, "/bin/tool") },
  "remove one of two names": {
    prepare: (p) => link(p, "/open/a", "/open/c"),
    call: (p) => unlink(p, "/open/a"),
  },
  "remove a file that is open": {
    prepare: (p) => open(p, "/open/a"),
    call: (p) => unlink(p, "/open/a"),
  },
  "remove a file that the disk Worker is at": {
    prepare: (p) => {
      open(p, "/open/a", { rights: READ_WRITE })
      p.write(0, 2 * PAGE)
      close(p, 0)
      freezePages(p)
    },
    call: (p) => unlink(p, "/open/a"),
  },
  "remove a file with changed pages": {
    prepare: (p) => {
      open(p, "/open/a", { rights: READ_WRITE })
      p.write(0, 2 * PAGE)
      close(p, 0)
    },
    call: (p) => unlink(p, "/open/a"),
  },
  "remove a file in several steps": {
    prepare: (p) => fillFarApart(p, "/open/file"),
    call: (p) => unlink(p, "/open/file"),
  },
  "remove a file in memory": { prepare: fileInMemory, call: (p) => unlink(p, `${MEMORY}/file`) },
  "remove a directory as if it were a file": { call: (p) => unlink(p, "/open/d") },
  "remove a dot as if it were a file": { call: (p) => unlink(p, "/open/.") },
  "remove nothing": { call: (p) => unlink(p, "/open/none") },
  "remove a file where only its owner may": { call: (p) => unlink(p.as(GROUP), "/home/u/file") },
  "remove a file where nobody may look": { call: (p) => unlink(p.as(STRANGER), "/home/u/file") },
  "remove a file with a long path": { call: (p) => unlink(p, winding("/open/", LONG)) },
  "remove a file that somebody watches": {
    prepare: watched,
    call: (p) => unlink(telling(p), "/open/a"),
  },
  "remove the only name of a file that somebody watches": {
    prepare: (p) => observe(p, "/open/a"),
    call: (p) => unlink(telling(p), "/open/a"),
  },
  "remove a file and make it again": {
    prepare: (p) => unlink(p, "/open/a"),
    call: (p) => open(p, "/open/a", CREATE),
  },

  // ---- rmdir ----
  "remove a directory": {
    prepare: (p) => as(p, OWNER, () => mkdir(p, "/home/u/more")),
    call: (p) => rmdir(p.as(OWNER), "/home/u/more"),
  },
  "remove a directory that is open": {
    prepare: (p) => {
      mkdir(p, "/open/more")
      open(p, "/open/more")
    },
    call: (p) => rmdir(p, "/open/more/"),
  },
  "remove a full directory": { call: (p) => rmdir(p, "/home") },
  "remove a file as if it were a directory": { call: (p) => rmdir(p, "/open/a") },
  "remove a link as if it were a directory": { call: (p) => rmdir(p, "/homel") },
  "remove a dot": { call: (p) => rmdir(p, "/open/d/.") },
  "remove two dots": { call: (p) => rmdir(p, "/open/d/..") },
  "remove the root": { call: (p) => rmdir(p, "//") },
  "remove a directory where only root may": { call: (p) => rmdir(p.as(OWNER), "/home/v") },
  "remove where a volume is": { prepare: mountMemory, call: (p) => rmdir(p, MEMORY) },
  "remove a directory in memory": {
    prepare: (p) => {
      mountMemory(p)
      mkdir(p, `${MEMORY}/more`)
    },
    call: (p) => rmdir(p.as(ROOT), `${MEMORY}/more`),
  },
  // The names of both come from its row, so the next one that gets it must not find them.
  "make a file where a directory was before": {
    // The write takes its pages first. Whoever clears up after a Worker that is gone gives them back.
    isInPieces: true,
    prepare: (p) => {
      mkdir(p, "/open/went")
      for (const name of ["a", "b"]) mkdir(p, `/open/went/${name}`)
      for (const name of ["a", "b"]) rmdir(p, `/open/went/${name}`)
      rmdir(p, "/open/went")
    },
    call: (p) => {
      open(p, "/open/file", CREATE)
      return p.write(0, 5 * PAGE)
    },
  },
}
