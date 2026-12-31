/**
 * What `inotify` watches and tells, and what ends its wait. The masks and the order of the events are those of Linux.
 * In a process of its own: `LAB_CORE=rust bun packages/waffle/tests/kernel/core/watched.ts [CASE...]`.
 */
import { WatchesInRust } from "../../../kernel/core/watches-in-rust.ts"
import { BYTES_AT_ONCE } from "../../../kernel/core/page.ts"
import { coreOf, pageBeside, pageProcess } from "./page-world.ts"
import { endProcess } from "../processes.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { DupFlag } from "../../../kernel/abi/file-calls.ts"
import { F, FD_CLOEXEC, G, Access, Errno, P } from "../../../kernel/tables/layout.ts"
import { Ready } from "../../../kernel/tables/process.ts"
import { Head, PAGE as STORE_PAGE, PAGE_WORDS, STEP_LOOKS } from "../../../kernel/tables/store.ts"
import {
  Change,
  ALL_CHANGES,
  Bit,
  EVENT_BYTES,
  InotifyState,
  MAX_FILE_WATCHES,
  MOST_BLOCKS,
} from "../../../kernel/tables/watches.ts"
import { ENOTSUP, FdFlag, Open, SetTime } from "../../../kernel/abi/wire.ts"
import { ROOT_INO } from "../../../kernel/tables/files.ts"
import { Flag } from "../../../kernel/tables/events.ts"
import { INOTIFY_BASE, Inotify, MAX_INOTIFY } from "../../../kernel/tables/rows.ts"
import { watchPath } from "../../../kernel/core-ts/terminals/watch-calls.ts"
import { LockKeeper } from "../lock-keeper.ts"
import { AT_CWD, LONG, OTHER, USERS, type World } from "../world.ts"
import { FIFO, makeFifo } from "./added.ts"
import { Core, coreNamed } from "./builds.ts"
import { eventsOf } from "./eventful.ts"
import { coreFile } from "./files.ts"
import { type Case, type Findings, isInRust, onWaits, runCases } from "./findings.ts"
import { FOLDER, mountOutside } from "./outside.ts"
import { toRead } from "./polling.ts"
import { BUFFER } from "./program.ts"
import {
  chmod,
  fchmod,
  fillAt,
  link,
  mkdir,
  open,
  openAs,
  readAt,
  rename,
  resize,
  Rights,
  rmdir,
  setTimes,
  setTimesOpen,
  symlink,
  truncate,
  unlink,
} from "./programs.ts"
import { childOf, secondThread } from "./relatives.ts"
import { chooseCore } from "./version.ts"
import { WatchProgram } from "./watching-program.ts"
import { auditWatches } from "../audit/watches.ts"

const NO_FOLLOW = 0
const NO_SUCH_FD = 40
const LONG_MS = 100_000
const BLOCK_BYTES = 65536
const PAGE = 65536
/** One change looks at so many places of the maps of a file. When it is longer, cutting it takes several. */
const FAR = (STEP_LOOKS + PAGE_WORDS) * STORE_PAGE
const OVERFLOW = `-1:${Bit.OVERFLOW.toString(16)}`
const CALLS = ["inotify_init1", "inotify_add_watch", "inotify_rm_watch", "fd_read"] as const

function programOf(): readonly [h: Hand, program: WatchProgram] {
  const h = new Hand(false)
  eventsOf(h.world)
  return [h, new WatchProgram(h)]
}
/** The page owns a separate descriptor. Its first wake starts a batch of records. */
function watchReads(world: World) {
  const { kernel, files: names } = world
  const into = new Uint8Array(BYTES_AT_ONCE)
  if (kernel.core) {
    const page = new WatchesInRust(coreOf(pageBeside(world)), pageProcess(world))
    const inotify = page.open()
    if (inotify < 0) throw new Error(`no page watcher: ${inotify}`)
    return { inotify, into, added: page.add("/open", Change.READ), take: () => page.take(into) }
  }
  const files = eventsOf(world)?.files
  if (!files) throw new Error("no comparison watches")
  const inotify = kernel.update(() => files.open(InotifyState.PAGE))
  const add = () => watchPath(names, files, inotify, ROOT_INO, "/open", Change.READ)
  const added = names.withNames(() => kernel.update(add))
  return { inotify, into, added, take: () => kernel.update(() => files.takeFor(inotify, into)) }
}
/** The tables hold together, and Rust has made these calls. */
function isGood(f: Findings, h: Hand, ...names: readonly string[]): void {
  f.isWhole(h)
  f.equal("the rows of inotify", auditWatches(h.world.kernel).join("; "), "")
  isInRust(f, h, ...(names.length > 0 ? names : CALLS))
}
/** What is told now. */
function tells(
  f: Findings,
  program: WatchProgram,
  fd: number,
  what: string,
  want: string | number,
): void {
  f.equal(what, program.news(fd), want)
}
function works(f: Findings, what: string, result: number): void {
  f.equal(what, result, 0)
}
const wantedOf = (h: Hand): number => h.world.words[h.world.at.base + Head.WATCHED]!
/** How many files have to stay in memory, although nobody may have them open. */
function staying(h: Hand): number {
  const { words, at } = h.world
  const bits = words.subarray(at.base + at.stays, at.base + at.pageTable)
  return Array.from(bits, (word) => (word >>> 0).toString(2).replaceAll(/[^1]/g, "").length).reduce(
    (sum, count) => sum + count,
    0,
  )
}
/** Reads a file that is open from its start on. */
function readsFile(f: Findings, program: WatchProgram, fd: number, bytes = 1): void {
  program.list([BUFFER, bytes])
  f.equal(`read of the file ${fd}`, program.read(fd), 0)
}

const cases: Readonly<Record<string, Case>> = {
  "a descriptor"(f) {
    const [h, program] = programOf()
    const { kernel } = h.world
    f.equal("the first", program.inotify(), 0)
    f.equal("with exec it closes", program.inotify(Flag.CLOEXEC), 1)
    f.equal("the flag", kernel.fdWord(h.task.home, 1) & FD_CLOEXEC, FD_CLOEXEC)
    f.equal("a flag that nobody knows", program.inotify(4), -Errno.INVAL)
    program.inotify(Flag.NONBLOCK)
    tells(f, program, 2, "nothing yet", Errno.AGAIN)
    program.list([BUFFER, 8])
    f.isTrue("a program can write to it", program.write(0) !== 0)
    for (let fd = 3; fd < MAX_INOTIFY; fd++) program.inotify()
    f.equal("too many", program.inotify(), -Errno.MFILE)
    f.equal("one ends", program.close(5), 0)
    f.equal("so there is room", program.inotify(), 5)
    isGood(f, h, "inotify_init1", "fd_close")
  },
  "what a program can watch"(f) {
    const [h, program] = programOf()
    const { READ, OPENED } = Change
    const fd = program.inotify(Flag.NONBLOCK)!
    const file = h.open("/open/a")
    f.equal("nothing to hear", program.observe(fd, "/open", 0), -Errno.INVAL)
    f.equal("nothing to hear, of nobody", program.observe(NO_SUCH_FD, "/open", 0), -Errno.INVAL)
    f.equal("no descriptor", program.observe(NO_SUCH_FD, "/open", READ), -Errno.BADF)
    f.equal("a file", program.observe(file, "/open", READ), -Errno.INVAL)
    const both = Bit.MASK_ADD | Bit.MASK_CREATE
    f.equal("add and create", program.observe(fd, "/open", READ | both), -Errno.INVAL)
    f.equal("no path", program.observe(fd, "", READ), -Errno.NOENT)
    f.equal("a path behind the memory", program.observeAt(fd, 4 * PAGE - 2, 9, READ), -Errno.FAULT)
    f.equal("no file", program.observe(fd, "/open/nobody", READ), -Errno.NOENT)
    f.equal("no directory", program.observe(fd, "/open/a", READ | Bit.ONLYDIR), -Errno.NOTDIR)
    f.equal("a link that goes on for ever", program.observe(fd, "/loop1", READ), -Errno.LOOP)
    f.equal("the first watch", program.observe(fd, "/open/a", READ), 1)
    f.equal("another file", program.observe(fd, `/open/${LONG}`, READ), 2)
    f.equal("the first one again", program.observe(fd, "/open/a", OPENED), 1)
    f.equal("only once", program.observe(fd, "/open/a", READ | Bit.MASK_CREATE), -Errno.EXIST)
    const links = [program.observe(fd, "/l2", READ), program.observe(fd, "/etc/passwd", READ)]
    f.equal("a link", links.join(), "3,3")
    f.equal("the link itself", program.observe(fd, "/l2", READ | Bit.DONT_FOLLOW), 4)
    f.equal("no such watch", program.forget(fd, 9), -Errno.INVAL)
    f.equal("no longer", program.forget(fd, 1), 0)
    f.equal("only once", program.forget(fd, 1), -Errno.INVAL)
    tells(f, program, fd, "what is gone", `1:${Bit.IGNORED.toString(16)}`)
    f.equal("a new number", program.observe(fd, "/open/a", READ), 5)
    h.as(3)
    program.by = h.task
    f.equal("nothing for a stranger", program.inotify(), 0)
    f.equal("a secret", program.observe(0, "/etc/shadow", READ), -Errno.ACCES)
    isGood(f, h, "inotify_init1", "inotify_rm_watch", "fd_read")
  },
  "nobody watches a folder of the computer, and nobody but the kernel has to know that"(f) {
    const [h, program] = programOf()
    mountOutside(h.world)
    const fd = program.inotify(Flag.NONBLOCK)!
    for (const path of [FOLDER, `${FOLDER}/a`])
      f.equal(path, program.observe(fd, path, ALL_CHANGES), -ENOTSUP)
    f.equal("the directory in which it is", program.observe(fd, "/open", ALL_CHANGES), 1)
    isGood(f, h, "inotify_add_watch")
  },
  "what happens in a directory"(f) {
    const [h, program] = programOf()
    const { by } = h.world
    const fd = program.inotify(Flag.NONBLOCK)!
    f.equal("a directory", program.observe(fd, "/open", ALL_CHANGES), 1)
    f.equal("a file in it", program.observe(fd, "/open/a", ALL_CHANGES), 2)
    const file = h.open("/open/a", { write: true })
    tells(f, program, fd, "open", "1:20 a, 2:20")
    readsFile(f, program, file)
    tells(f, program, fd, "read", "1:1 a, 2:1")
    readsFile(f, program, file, 10_000)
    tells(f, program, fd, "read the rest", "1:1 a, 2:1")
    readsFile(f, program, file)
    tells(f, program, fd, "nothing is left to read", Errno.AGAIN)
    program.list([BUFFER, 5])
    f.equal("write", program.write(file), 0)
    f.equal("close", program.close(file), 0)
    tells(f, program, fd, "write and close", "1:2 a, 2:2, 1:8 a, 2:8")
    works(f, "a new directory", by.mkdir(h.task, AT_CWD, "/open/new-one", 0o755))
    works(f, "another name", by.rename(h.task, AT_CWD, "/open/new-one", AT_CWD, "/open/two"))
    const [made, from, to] = String(program.news(fd)).split(", ")
    f.equal("a directory", made, "1:40000100 new-one")
    const pair = from!.split("#")[1]
    f.isTrue("a move without a number", Number(pair) > 0)
    f.equal(
      "the halves of a move",
      `${from}, ${to}`,
      `1:40000040 new-one #${pair}, 1:40000080 two #${pair}`,
    )
    works(f, "a file goes", by.unlink(h.task, AT_CWD, "/open/a"))
    tells(f, program, fd, "a file goes", "1:200 a, 2:4, 2:400, 2:8000")
    isGood(f, h)
  },
  "names that come, move and go"(f) {
    const [h, program] = programOf()
    const fd = program.inotify(Flag.NONBLOCK)!
    for (const path of ["/open", "/open/d", "/open/a", "/open/b"])
      program.observe(fd, path, ALL_CHANGES)
    const told = (what: string, answer: number, want: string): void => {
      works(f, what, answer)
      f.equal(`${what} is told`, toldOf(f, program, fd), want)
    }
    told("a directory", mkdir(h, "/open/more"), "1:40000100 more")
    told("a link", symlink(h, "a", "/open/link"), "1:100 link")
    told("another name", link(h, "/open/a", "/open/d/a2"), "3:4, 2:100 a2")
    told("a move", rename(h, "/open/link", "/open/d/link"), "1:40 link #, 2:80 link #")
    told("a move to itself", rename(h, "/open/a", "/open/d/a2"), String(Errno.AGAIN))
    told("onto another", rename(h, "/open/b", "/open/a"), "1:40 b #, 1:80 a #, 3:4, 4:800")
    told("the last name", unlink(h, "/open/d/a2"), "2:200 a2, 3:4, 3:400, 3:8000")
    told("a link goes", unlink(h, "/open/d/link"), "2:200 link")
    told("a directory goes", rmdir(h, "/open/more"), "1:40000200 more")
    const moved = "1:40000040 d #, 1:40000080 e2 #, 2:800"
    told("a directory moves", rename(h, "/open/d", "/open/e2"), moved)
    told("and goes", rmdir(h, "/open/e2"), "1:40000200 e2, 2:400, 2:8000")
    works(f, "elsewhere", mkdir(h, "/etc/more"))
    tells(f, program, fd, "elsewhere", Errno.AGAIN)
    const changes = ["path_create_directory", "path_link", "path_remove_directory"]
    isGood(f, h, ...changes, "path_rename", "path_symlink", "path_unlink_file")
  },
  "files that open and close"(f) {
    const [h, program] = programOf()
    const fd = program.inotify(Flag.NONBLOCK)!
    for (const path of ["/open", "/open/d"]) program.observe(fd, path, ALL_CHANGES)
    works(f, "another name", link(h, "/open/a", "/open/d/a2"))
    works(f, "a link", symlink(h, "/open/d/a2", "/home/u/to-a"))
    program.news(fd)
    const told = (what: string, file: number, opened: string, closed: string): void => {
      f.isTrue(`${what}: ${file}`, file >= 0)
      f.equal(`${what} opens`, String(program.news(fd)), opened)
      f.equal("close", program.close(file), 0)
      f.equal(`${what} closes`, String(program.news(fd)), closed)
    }
    const [writes, makes] = [{ write: true }, { write: true, flags: Open.CREAT }]
    const nothing = String(Errno.AGAIN)
    told("to read", h.open("/open/b"), "1:20 b", "1:10 b")
    told("to write", h.open("/open/b", writes), "1:20 b", "1:8 b")
    told("a new one", h.open("/open/one", makes), "1:100 one, 1:20 one", "1:8 one")
    told("one that is there", h.open("/open/one", makes), "1:20 one", "1:8 one")
    const makesEmpty = { write: true, flags: Open.CREAT | Open.TRUNC }
    told("a new one that is to be empty", h.open("/open/2", makesEmpty), "1:100 2, 1:20 2", "1:8 2")
    const empties = { write: true, flags: Open.TRUNC }
    told("one that is emptied", h.open("/open/one", empties), "1:20 one, 1:2 one", "1:8 one")
    const made = "made-through-a-link"
    told("through a link", h.open("/open/new", makes), `1:100 ${made}, 1:20 ${made}`, `1:8 ${made}`)
    told("one of its two names", h.open("/open/d/a2"), "2:20 a2", "2:10 a2")
    told("the other", h.open("/open/a"), "1:20 a", "1:10 a")
    told("the one of a link", h.open("/home/u/to-a"), "2:20 a2", "2:10 a2")
    const long = `/home/u/${"./".repeat(60)}to-a`
    told("a long way", h.open(long), "2:20 a2", "2:10 a2")
    told("a long way with a new file", h.open(long, makes), "2:20 a2", "2:8 a2")
    told("a directory", h.open("/open/d"), "1:40000020 d, 2:40000020", "1:40000010 d, 2:40000010")
    told("only a name", h.open("/open/a", { flags: Open.PATH }), nothing, nothing)
    told("elsewhere", h.open("/home/u/file"), nothing, nothing)
    isGood(f, h, "path_open_mode", "fd_close")
  },
  "a FIFO that opens and closes"(f) {
    const [h, program] = programOf()
    const fd = program.inotify(Flag.NONBLOCK)!
    program.observe(fd, "/open", ALL_CHANGES)
    makeFifo(h.world)
    tells(f, program, fd, "a new one", "1:100 fifo")
    const reader = openAs(h, FIFO, Rights.READ, FdFlag.NONBLOCK)
    tells(f, program, fd, "its reader", "1:20 fifo")
    const writer = openAs(h, FIFO, Rights.WRITE, FdFlag.NONBLOCK)
    tells(f, program, fd, "its writer", "1:20 fifo")
    program.close(writer)
    tells(f, program, fd, "without its writer", "1:8 fifo")
    program.close(reader)
    tells(f, program, fd, "without its reader", "1:10 fifo")
    isGood(f, h, "path_open_mode", "fd_close")
  },
  "the last who has a file"(f) {
    const [h, program] = programOf()
    const { kernel } = h.world
    const fd = program.inotify(Flag.NONBLOCK)!
    const read = h.open("/open/a")
    const written = h.open("/open/b", { write: true })
    const other = h.open("/etc/passwd")
    const copy = 9
    program.observe(fd, "/open", ALL_CHANGES)
    f.equal("dup", program.dup(read, copy), copy)
    f.equal("one of two closes", program.close(read), 0)
    tells(f, program, fd, "one of two", Errno.AGAIN)
    const child = childOf(h, h.task)
    for (const each of [written, copy, other]) program.close(each)
    tells(f, program, fd, "the child has them", Errno.AGAIN)
    program.by = child
    f.equal("dup2", program.dup(other, copy, DupFlag.EXACT), copy)
    tells(f, program, fd, "another takes its place", "1:10 a")
    program.by = undefined
    endProcess(kernel, child.slot, 0)
    tells(f, program, fd, "the child ends", "1:8 b")
    isGood(f, h, "fd_close", "fd_dup", "end")
  },
  "a write by its name"(f) {
    const [h, program] = programOf()
    const fd = program.inotify(Flag.NONBLOCK)!
    for (const path of ["/open", "/open/b"]) program.observe(fd, path, Change.WRITTEN)
    const file = h.open("/open/b", { write: true })
    const writes = (bytes: number): void => {
      program.list([BUFFER, bytes])
      f.equal(`write ${bytes}`, program.write(file), 0)
    }
    writes(1)
    writes(8192)
    tells(f, program, fd, "twice the same, by turns", "1:2 b, 2:2, 1:2 b, 2:2")
    works(f, "another name", rename(h, "/open/b", "/open/d/c"))
    writes(3)
    tells(f, program, fd, "no longer in this directory", "2:2")
    works(f, "back", rename(h, "/open/d/c", "/open/c"))
    writes(3)
    tells(f, program, fd, "by its new name", "1:2 c, 2:2")
    // What the directory still hears of such a file is in `repaired.ts`.
    f.equal("only the file is watched", program.forget(fd, 1), 0)
    program.news(fd)
    works(f, "without a name", unlink(h, "/open/c"))
    writes(3)
    tells(f, program, fd, "only the file", "2:2")
    isGood(f, h, "fd_write", "path_rename", "path_unlink_file")
  },
  // Which change each of them is called is what Linux says.
  "modes, times and sizes"(f) {
    const [h, program] = programOf()
    const fd = program.inotify(Flag.NONBLOCK)!
    const ALL = Change.READ | Change.WRITTEN | Change.ATTRIBUTES
    for (const path of ["/open", "/open/b", "/etc"]) program.observe(fd, path, ALL)
    const file = h.open("/open/b", { write: true })
    const { ATIME, MTIME, ATIME_NOW, MTIME_NOW } = SetTime
    const BOTH = ATIME | MTIME
    const calls: readonly (readonly [what: string, call: () => number, want: string])[] = [
      ["chmod", () => chmod(h, "/open/b", 0o600), "1:4 b, 2:4"],
      ["chmod behind two links", () => chmod(h, "/l2", 0o600), "3:4 passwd"],
      ["chmod of a directory", () => chmod(h, "/open/d", 0o700), "1:40000004 d"],
      ["chmod of a watched one", () => chmod(h, "/open", 0o777), "1:40000004"],
      ["fchmod", () => fchmod(h, file, 0o666), "1:4 b, 2:4"],
      ["both times", () => setTimes(h, "/open/b"), "1:4 b, 2:4"],
      ["the last read", () => setTimes(h, "/open/b", ATIME), "1:1 b, 2:1"],
      ["the last write", () => setTimes(h, "/open/b", MTIME), "1:2 b, 2:2"],
      ["neither", () => setTimes(h, "/open/b", 0), ""],
      ["both of a link itself", () => setTimes(h, "/open/slash", BOTH, NO_FOLLOW), "1:4 slash"],
      ["both by the descriptor", () => setTimesOpen(h, file), "1:4 b, 2:4"],
      ["the last read now", () => setTimesOpen(h, file, ATIME_NOW), "1:1 b, 2:1"],
      ["the last write now", () => setTimesOpen(h, file, MTIME_NOW), "1:2 b, 2:2"],
      ["ftruncate", () => resize(h, file, 40_000), "1:2 b, 2:2"],
      ["truncate", () => truncate(h, "/open/b", 7), "1:2 b, 2:2"],
      ["pread", () => readAt(h, h.open("/open/b"), 2, 3), "1:1 b, 2:1"],
      ["pread at the end", () => readAt(h, h.open("/open/b"), 7, 3), ""],
    ]
    for (const [what, call, want] of calls) {
      works(f, what, call())
      const told = program.news(fd)
      f.equal(`what ${what} tells`, told === Errno.AGAIN ? "" : told, want)
    }
    isGood(f, h, "path_filestat_set_mode", "fd_filestat_set_mode", "path_truncate", "fd_pread")
    isGood(f, h, "path_filestat_set_times", "fd_filestat_set_times", "fd_filestat_set_size")
  },
  "a file that has lost the name by which its size changes"(f) {
    const [h, program] = programOf()
    const fd = program.inotify(Flag.NONBLOCK)!
    for (const path of ["/open", "/open/d"])
      program.observe(fd, path, Change.WRITTEN | Change.ATTRIBUTES)
    const file = h.open("/open/b", { write: true })
    works(f, "another name", link(h, "/open/b", "/open/d/c"))
    program.news(fd)
    works(f, "truncate", truncate(h, "/open/d/c", 5))
    tells(f, program, fd, "by the name of the path", "2:2 c")
    works(f, "chmod", chmod(h, "/open/d/c", 0o600))
    tells(f, program, fd, "that one too", "2:4 c")
    works(f, "ftruncate", resize(h, file, 6))
    tells(f, program, fd, "by the name with which it was opened", "1:2 b")
    works(f, "without the first name", unlink(h, "/open/b"))
    program.news(fd)
    works(f, "fchmod", fchmod(h, file, 0o666))
    tells(f, program, fd, "by the name that is left", "2:4 c")
    isGood(f, h)
  },
  "a cut in several steps"(f) {
    const [h, program] = programOf()
    const fd = program.inotify(Flag.NONBLOCK)!
    const file = longFile(f, h)
    program.observe(fd, "/open", Change.WRITTEN)
    works(f, "ftruncate", resize(h, file, 1))
    tells(f, program, fd, "told once", "1:2 big")
    isGood(f, h, "fd_filestat_set_size")
  },
  "a file that takes several steps to empty, and one to cut by its name"(f) {
    const [h, program] = programOf()
    const fd = program.inotify(Flag.NONBLOCK)!
    const ALL = Change.WRITTEN | Change.OPENED | Change.CLOSED_WRITER | Change.CLOSED_READER
    for (const [what, call, want] of [
      ["truncate", () => truncate(h, "/open/big", 1), "1:2 big"],
      [
        "O_TRUNC",
        () => h.world.five.close(open(h, "/open/big", Open.TRUNC)),
        // An `inotify` gives no number twice.
        "2:20 big, 2:2 big, 2:8 big",
      ],
    ] as const) {
      f.equal("close", h.world.five.close(longFile(f, h)), 0)
      const watch = program.observe(fd, "/open", ALL)!
      f.equal(what, call(), 0)
      tells(f, program, fd, what, want)
      program.forget(fd, watch)
      program.news(fd)
    }
    isGood(f, h, "path_truncate", "path_open_mode")
  },
  "a write of more than one stage, and one of several steps"(f) {
    const [h, program] = programOf()
    const fd = program.inotify(Flag.NONBLOCK)!
    program.observe(fd, "/open", Change.WRITTEN)
    const file = h.open("/open/b", { write: true })
    for (const bytes of [40_000, 150_000]) {
      program.list([BUFFER, bytes])
      f.equal(`write of ${bytes}`, program.write(file), 0)
      f.equal("how much", program.moved, bytes)
      tells(f, program, fd, `what a write of ${bytes} tells`, "1:2 b")
    }
    isGood(f, h, "fd_write")
  },
  "another file is written between two steps of a cut, or of an opening that empties a file"(f) {
    for (const [what, call, name] of [
      ["ftruncate", (h, file) => resize(h, file, 1), "fd_filestat_set_size"],
      ["O_TRUNC", (h) => Math.min(0, open(h, "/open/big", Open.TRUNC)), "path_open_mode"],
    ] as readonly [string, (h: Hand, file: number) => number, string][]) {
      let steps = 0
      while (toldOnce(f, what, call, name, steps + 1)) steps++
      f.isTrue(`${what} takes several steps`, steps > 1)
    }
  },
  "a read in several steps"(f) {
    const [h, program] = programOf()
    h.world.root.put("/open/big", new Uint8Array(40_000))
    const fd = program.inotify(Flag.NONBLOCK)!
    program.observe(fd, "/open", Change.READ)
    const file = h.open("/open/big")
    program.list([BUFFER, 30_000], [BUFFER, 5])
    f.equal("read", program.read(file), 0)
    f.equal("how much", program.moved, 30_005)
    tells(f, program, fd, "told once", "1:1 big")
    readsFile(f, program, file, 30_000)
    f.equal("the rest", program.moved, 9_995)
    tells(f, program, fd, "told again", "1:1 big")
    isGood(f, h)
  },
  "names of every length"(f) {
    const [h, program] = programOf()
    const { root } = h.world
    const fd = program.inotify(Flag.NONBLOCK)!
    program.observe(fd, "/open/d", Change.READ)
    for (const length of [1, 3, 4, 7, 8, 15, 16, 27, 28, 29, 31, 32, 87, 88, 89, 254, 255]) {
      const name = Array.from({ length }, (_, i) => String.fromCharCode(97 + (i % 26))).join("")
      root.put(`/open/d/${name}`, new Uint8Array(3))
      const file = h.open(`/open/d/${name}`)
      readsFile(f, program, file)
      readsFile(f, program, file)
      tells(f, program, fd, `${length} bytes, once`, `1:1 ${name}`)
      // Another one that differs only at its end.
      const other = `${name.slice(0, -1)}_`
      root.put(`/open/d/${other}`, new Uint8Array(3))
      const second = h.open(`/open/d/${other}`)
      for (const each of [file, second]) readsFile(f, program, each)
      tells(f, program, fd, `two of ${length} bytes`, `1:1 ${name}, 1:1 ${other}`)
      for (const each of [file, second]) program.close(each)
    }
    isGood(f, h)
  },
  "a whole tree"(f) {
    const [h, program] = programOf()
    const { root } = h.world
    const fd = program.inotify(Flag.NONBLOCK)!
    const tree = Change.READ | Bit.RECURSIVE
    for (const path of ["/", "/home", "/home/u/pub"]) program.observe(fd, path, tree)
    f.equal("only itself", program.observe(fd, "/home/u", Change.READ), 4)
    root.mkdir(`/home/u/pub/deep/er/${LONG}/x`)
    const at = `home/u/pub/deep/er/${LONG}/x/file`
    root.put(`/${at}`, new Uint8Array(20_000))
    const file = h.open(`/${at}`)
    const below = (path: string): string => at.slice(path.length)
    readsFile(f, program, file)
    const all = `3:1 ${below("home/u/pub/")}, 2:1 ${below("home/")}, 1:1 ${at}`
    tells(f, program, fd, "far below", all)
    readsFile(f, program, file)
    readsFile(f, program, file)
    const twice = String(program.news(fd)).split(", ")
    f.equal("each time", twice.join(), all.split(", ").concat(all.split(", ")).join())
    const near = h.open("/home/u/file")
    readsFile(f, program, near)
    tells(
      f,
      program,
      fd,
      "in the one that is watched alone",
      "4:1 file, 2:1 u/file, 1:1 home/u/file",
    )
    const outside = h.open("/etc/passwd")
    readsFile(f, program, outside)
    tells(f, program, fd, "elsewhere", "1:1 etc/passwd")
    isGood(f, h)
  },
  "a path that is too long"(f) {
    const [h, program] = programOf()
    const { by } = h.world
    const fd = program.inotify(Flag.NONBLOCK)!
    program.observe(fd, "/open", Change.READ | Bit.RECURSIVE)
    const name = "n".repeat(255)
    // From the watched directory on, 16 names and the slashes between them have exactly the 4096 bytes that a record has room for.
    let path = "/open/d"
    f.equal("where it begins", by.chdir(h.task, "/open"), 0)
    for (let i = 0; i < 15; i++) {
      works(f, `directory ${i}`, by.mkdir(h.task, AT_CWD, name, 0o755))
      works(f, `into directory ${i}`, by.chdir(h.task, name))
    }
    const reads = (file: string): void => {
      readsFile(f, program, h.open(file))
    }
    for (const [file, wanted] of [
      ["f".repeat(255), 4095],
      ["g".repeat(254), 4094],
    ] as const) {
      works(f, "a file", putIn(h, file))
      reads(file)
      const told = String(program.news(fd, 8192))
      f.equal(`a path of ${wanted}`, told.length - "1:1 ".length, wanted)
      path = told
    }
    f.isTrue("it ends with the file", path.endsWith(`/${"g".repeat(254)}`))
    works(f, "one more directory", by.mkdir(h.task, AT_CWD, "d", 0o755))
    works(f, "into that one", by.chdir(h.task, "d"))
    works(f, "a file", putIn(h, "f".repeat(255)))
    reads("f".repeat(255))
    tells(f, program, fd, "no room for it", OVERFLOW)
    isGood(f, h)
  },
  "one change only"(f) {
    const [h, program] = programOf()
    const fd = program.inotify(Flag.NONBLOCK)!
    program.observe(fd, "/open", Change.READ | Bit.ONESHOT)
    const file = h.open("/open/a")
    for (let i = 0; i < 2; i++) readsFile(f, program, file)
    tells(f, program, fd, "once", "1:1 a, 1:8000")
    f.equal("nobody wants to hear any more", wantedOf(h), 0)
    f.equal("again", program.observe(fd, "/open", Change.READ), 2)
    f.equal("more", program.observe(fd, "/open", Change.OPENED | Bit.MASK_ADD), 2)
    program.close(h.open("/open/b"))
    readsFile(f, program, file)
    tells(f, program, fd, "both", "2:20 b, 2:1 a")
    f.equal("something else", program.observe(fd, "/open", Change.CLOSED_READER), 2)
    readsFile(f, program, file)
    program.close(h.open("/open/b"))
    tells(f, program, fd, "only that", "2:10 b")
    const tree = Change.READ | Bit.RECURSIVE | Bit.ONESHOT
    for (const path of ["/", "/home"]) program.observe(fd, path, tree)
    const below = h.open("/home/u/file")
    for (let i = 0; i < 2; i++) readsFile(f, program, below)
    const once = "4:1 u/file, 4:8000, 3:1 home/u/file, 3:8000"
    tells(f, program, fd, "once for each tree", once)
    isGood(f, h)
  },
  "more than a reader takes"(f) {
    const [h, program] = programOf()
    const fd = program.inotify(Flag.NONBLOCK)!
    program.observe(fd, "/open", Change.READ)
    const [first, second] = [h.open("/open/a"), h.open(`/open/${LONG}`)]
    const blocks = h.world.words[G.Blocks]!
    const [short, long] = [EVENT_BYTES + 16, EVENT_BYTES + 64]
    const perBlock = Math.floor((BLOCK_BYTES - 8) / (short + long))
    const pairs = (count: number): void => {
      for (let i = 0; i < count; i++)
        for (const file of [first, second]) {
          program.seekTo(file, 0)
          readsFile(f, program, file)
        }
    }
    pairs(4)
    f.equal("too little room", program.news(fd, short - 1), Errno.INVAL)
    f.equal("room for one", program.news(fd, short + long - 1), "1:1 a")
    f.equal("room for no more", program.news(fd, long - 1), Errno.INVAL)
    f.equal("the next", program.news(fd, long + short), `1:1 ${LONG}, 1:1 a`)
    program.news(fd)
    f.equal("all of it", program.news(fd), Errno.AGAIN)
    f.equal("the block is given back", h.world.words[G.Blocks], blocks)
    pairs(perBlock + 3)
    f.equal("two blocks", h.world.words[G.Blocks], blocks + 2)
    let count = 0
    for (let news = program.news(fd); typeof news === "string"; news = program.news(fd))
      count += news.split(", ").length
    f.equal("nothing is lost", count, 2 * (perBlock + 3))
    pairs(MOST_BLOCKS * (perBlock + 1))
    f.equal("no more than that", h.world.words[G.Blocks], blocks + MOST_BLOCKS)
    let last = ""
    for (let news = program.news(fd); typeof news === "string"; news = program.news(fd))
      last = news.split(", ").at(-1)!
    f.equal("something was lost", last, OVERFLOW)
    pairs(1)
    tells(f, program, fd, "from then on it is told again", `1:1 a, 1:1 ${LONG}`)
    f.equal("no block is left", h.world.words[G.Blocks], blocks)
    isGood(f, h)
  },
  "poll and epoll"(f) {
    const [h, program] = programOf()
    const other = new WatchProgram(h)
    const [fd, epoll] = [program.inotify()!, program.epoll()!]
    program.observe(fd, "/open", Change.READ)
    const file = h.open("/open/a")
    f.equal("watched", program.watch(epoll, fd, Ready.In | Ready.Out), 0)
    f.equal("nothing yet", program.wait(epoll, 0), 0)
    f.equal("no events", program.told, "")
    onWaits(program, () => readsFile(f, other, file))
    f.equal("a wait", program.wait(epoll, LONG_MS), 0)
    f.equal("the event", program.told, "0 in")
    f.equal("the record", program.news(fd), "1:1 a")
    f.equal("no more", program.wait(epoll, 0), 0)
    f.equal("no more events", program.told, "")
    onWaits(program, () => readsFile(f, other, file))
    f.equal("a poll", program.poll(toRead(fd)), 0)
    f.equal("the record after it", program.news(fd), "1:1 a")
    isGood(f, h, "inotify_init1", "inotify_add_watch", "epoll_ctl", "epoll_pwait", "poll_oneoff")
  },
  "a wait for news"(f) {
    const [h, program] = programOf()
    const other = new WatchProgram(h)
    const fd = program.inotify()!
    program.observe(fd, "/open", Change.READ)
    const file = h.open("/open/a")
    const waits = onWaits(program, { unheard: () => void program.close(h.open("/open/b")) }, () =>
      readsFile(f, other, file),
    )
    f.equal("only what is watched", program.news(fd), "1:1 a")
    f.equal("waits", waits(), 2)
    isGood(f, h, "inotify_init1", "inotify_add_watch")
  },
  "a file that has lost the name by which it was opened"(f) {
    const [h, program] = programOf()
    const { by } = h.world
    const fd = program.inotify(Flag.NONBLOCK)!
    const file = h.open("/open/a")
    works(f, "another name", by.link(h.task, AT_CWD, "/open/a", false, AT_CWD, "/open/other"))
    program.observe(fd, "/open", Change.READ)
    readsFile(f, program, file)
    tells(f, program, fd, "the name by which it was opened", "1:1 a")
    works(f, "that name goes", by.unlink(h.task, AT_CWD, "/open/a"))
    readsFile(f, program, file)
    tells(f, program, fd, "the name that it still has", "1:1 other")
    isGood(f, h)
  },
  "a file stays in memory as long as somebody watches it"(f) {
    const [h, program] = programOf()
    const [one, two] = [program.inotify()!, program.inotify()!]
    f.equal("nobody watches", staying(h), 0)
    const watch = program.observe(one, "/open/a", Change.READ)!
    program.observe(two, "/open/a", Change.READ)
    program.observe(two, "/open", Change.READ)
    f.equal("a file and a directory", staying(h), 2)
    program.forget(one, watch)
    f.equal("another one watches it", staying(h), 2)
    program.close(two)
    f.equal("nobody watches any more", staying(h), 0)
    isGood(f, h, "inotify_init1", "inotify_add_watch", "inotify_rm_watch", "fd_close")
  },
  "the page hears once that there is something for it"(f) {
    const [h, program] = programOf()
    const { kernel } = h.world
    const { inotify, into, added, take } = watchReads(h.world)
    f.equal("a watch", added, 1)
    const wakes = (): number =>
      kernel.words[INOTIFY_BASE + inotify * Inotify.WORDS + Inotify.PageWake]!
    const before = wakes()
    const file = h.open("/open/a")
    readsFile(f, program, file)
    f.equal("the first change wakes it", wakes(), before + 1)
    // Of another file, because the same news twice in a row are one record and would wake nobody anyway.
    readsFile(f, program, h.open("/open/b"))
    f.equal("the next one doesn't", wakes(), before + 1)
    // The page may not sleep. It asks again, and nothing is lost meanwhile. The comparison host would wait here for ever.
    if (kernel.core) {
      const lock = new LockKeeper(kernel, OTHER)
      lock.take()
      f.equal("another Worker has the lock", take(), undefined)
      lock.drop()
    }
    const bytes = EVENT_BYTES + 16
    f.equal("two records", take(), 2 * bytes)
    for (const [index, name] of ["a", "b"].entries()) {
      const at = index * bytes
      const [watch, change] = new Int32Array(into.buffer, at)
      f.equal(`whose the one of ${name} is`, watch, added)
      f.equal(`what the one of ${name} says`, change, Change.READ)
      f.equal("its name", String.fromCharCode(into[at + EVENT_BYTES]!), name)
    }
    f.equal("then nothing is left", take(), 0)
    readsFile(f, program, file)
    f.equal("a change after that wakes it again", wakes(), before + 2)
    isGood(f, h, "fd_read")
  },
  "no room for one more watch"(f) {
    const [h, program] = programOf()
    const watchers = Array.from({ length: MAX_INOTIFY }, () => program.inotify()!)
    const paths = Array.from(
      { length: MAX_FILE_WATCHES / MAX_INOTIFY },
      (_, file) => `/open/w${file}`,
    )
    for (const path of paths) program.close(h.open(path, { write: true, flags: Open.CREAT }))
    const watchAll = (path: string): boolean =>
      watchers.every((fd) => program.observe(fd, path, Change.READ)! > 0)
    f.isTrue("a watch failed", paths.every(watchAll))
    f.equal("one more", program.observe(0, "/open", Change.READ), -Errno.NOSPC)
    f.equal("another mask for one that is there", program.observe(0, "/open/w0", Change.OPENED), 1)
    f.equal("no longer", program.forget(0, 1), 0)
    f.equal("so there is room", program.observe(0, "/open", Change.READ), paths.length + 1)
    isGood(f, h, "inotify_add_watch", "inotify_rm_watch")
  },
  "it closes with its watches"(f) {
    const [h, program] = programOf()
    const { words } = h.world
    const blocks = words[G.Blocks]!
    const [one, two] = [program.inotify(Flag.NONBLOCK)!, program.inotify(Flag.NONBLOCK)!]
    for (const path of ["/open", "/open/a", "/etc"]) program.observe(one, path, Change.READ)
    program.observe(two, "/open/a", Change.OPENED)
    const file = h.open("/open/a")
    readsFile(f, program, file)
    f.equal("the blocks", words[G.Blocks], blocks + 3)
    f.equal("the first closes", program.close(one), 0)
    f.equal("its block goes", words[G.Blocks], blocks + 2)
    f.equal("what the second wants", wantedOf(h), Change.OPENED | Change.GONE)
    tells(f, program, two, "it still hears", "1:20")
    f.equal("the second closes", program.close(two), 0)
    f.equal("nobody wants to hear", wantedOf(h), 0)
    f.equal("all blocks are free", words[G.Blocks], blocks)
    isGood(f, h, "fd_close")
  },
  "it ends with its process"(f) {
    const [h, program] = programOf()
    const { kernel, words } = h.world
    const blocks = words[G.Blocks]!
    const child = childOf(h, h.task)
    program.by = child
    const fd = program.inotify()!
    for (const path of ["/open", "/open/a", "/etc"]) program.observe(fd, path, ALL_CHANGES)
    h.open("/open/a")
    endProcess(kernel, child.slot, 0)
    f.equal("nobody wants to hear", wantedOf(h), 0)
    f.equal("all blocks are free", words[G.Blocks], blocks)
    f.isWhole(h)
  },
  "another thread closes the descriptor of a wait"(f) {
    const [h, program] = programOf()
    const { kernel } = h.world
    const [other, reader] = [new WatchProgram(h), new WatchProgram(h)]
    const file = h.open("/open/a")
    reader.by = childOf(h, h.task)
    const fd = program.inotify()!
    program.observe(fd, "/open", Change.READ)
    const watching = kernel.file(h.task.home, fd)
    other.by = secondThread(h)
    const waits = onWaits(program, () => {
      f.equal("close", other.close(fd), 0)
      readsFile(f, reader, file)
    })
    f.equal("the wait goes on with its file", program.news(fd), "1:1 a")
    f.equal("waits", waits(), 1)
    f.equal("the file is closed afterwards", kernel.fileWord(watching, F.Kind), 0)
    f.equal("a file that the thread keeps", kernel.proc(h.task.slot, P.Uses), 0)
    f.equal("nobody wants to hear any more", wantedOf(h), 0)
    isGood(f, h)
  },
}
/** What is told, without the number that joins the two halves of a move. It is the same in both, and another one each time. */
function toldOf(f: Findings, program: WatchProgram, fd: number): string {
  const news = String(program.news(fd))
  const pairs = Array.from(news.matchAll(/#(\d+)/g), ([, pair]) => pair)
  f.equal("moves", new Set(pairs).size, pairs.length / 2)
  return news.replaceAll(/#\d+/g, "#")
}
/** `/open/big`, with a byte here and there. Its end is `FAR` from its start. */
function longFile(f: Findings, h: Hand): number {
  const file = h.open("/open/big", { write: true, flags: Open.CREAT })
  for (let place = 0; place <= FAR; place += PAGE_WORDS * STORE_PAGE)
    works(f, `a byte at ${place}`, fillAt(h, file, place, 1))
  return file
}
/**
 * Makes `call` empty a long file, and another file is written before its lock number `at`. Whoever watches hears once of each of
 * them. The same news twice in a row would be one, so only the other file shows how often something is told. Answers whether the
 * call has so many locks.
 */
function toldOnce(
  f: Findings,
  what: string,
  call: (h: Hand, file: number) => number,
  name: string,
  at: number,
): boolean {
  const [h, program] = programOf()
  const fd = program.inotify(Flag.NONBLOCK)!
  const file = longFile(f, h)
  program.observe(fd, "/open", Change.WRITTEN)
  let locks = 0
  const write = (): void => {
    h.world.meanwhile = ++locks < at ? write : undefined
    // Somebody in another Worker.
    if (locks === at) writeInto(h.other, "/open/b")
  }
  h.world.meanwhile = write
  works(f, what, call(h, file))
  h.world.meanwhile = undefined
  if (locks < at) return false
  const told = String(program.news(fd)).split(", ").toSorted().join(", ")
  f.equal(`${what}, another file before lock ${at}`, told, "1:2 b, 1:2 big")
  isGood(f, h, name)
  return true
}
/** Some other program does it. */
function writeInto({ by, tasks }: World, path: string): void {
  const writer = tasks.at(USERS.length - 1)!
  const fd = by.open(writer, AT_CWD, path, true, 0, Access.Write, 0, 0)
  if (by.write(writer, fd, new Uint8Array(3)) !== 3) throw new Error(`${path} can't be written`)
  by.close(writer, fd)
}
/** Another file where the program works. */
function putIn({ task, world: { by } }: Hand, name: string): number {
  const fd = by.open(task, AT_CWD, name, true, Open.CREAT, Access.Write, 0, 0o644)
  if (fd < 0) return fd
  by.write(task, fd, new Uint8Array(3))
  return by.close(task, fd)
}

/** This one acts between two steps of the module, which only the build for tests lets it do. */
const NEEDS_STEPS =
  "another file is written between two steps of a cut, or of an opening that empties a file"
const chosen = coreNamed(process.env.LAB_CORE)
await chooseCore(chosen, coreFile)
await runCases(cases, (name) => name === NEEDS_STEPS && chosen !== Core.CHECKED)
