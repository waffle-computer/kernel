/** The cases of `repaired.ts` about files: how much room they take, and what a caller may ask about them. */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Clock, ENXIO, FdFlag, FT_CHAR, Open } from "../../../kernel/abi/wire.ts"
import { NO_STRINGS } from "../../../kernel/abi/exec-request.ts"
import { NO_ADAPTER } from "../../../kernel/late/adapted.ts"
import { MemoryBudget } from "../../../kernel/worker/instances/memory-budget.ts"
import { expectProgramClosed, openedProgram } from "../program-files.ts"
import { programsFor, Starting } from "../../../kernel/worker/starting.ts"
import {
  type OpenPrograms,
  ProgramFile,
  StoredContents,
} from "../../../kernel/worker/program-file.ts"
import { Errno } from "../../../kernel/tables/layout.ts"
import { Unfinished } from "../../../kernel/worker/task/unfinished.ts"
import { makeWorld } from "../world.ts"
import { BUFFER, Program } from "./program.ts"
import { FIFO, makeFifo } from "./added.ts"
import { EventProgram } from "./eventful-program.ts"
import { ColdFile } from "./cold-file.ts"
import { type Cases, isInRust } from "./findings.ts"
import {
  access,
  blocksOf,
  close,
  fillAt,
  fstat,
  link,
  moved,
  open,
  openAs,
  rename,
  Rights,
  setTimesOpen,
  unlink,
  resize,
  seek,
  stat,
} from "./programs.ts"

const [PAGE, MEGABYTE] = [4096, 1024 * 1024]
/** `stat` counts 512 bytes. */
const PAGE_BLOCKS = 8
/** Of the pages of a file so many have their places in the inode, and so many more in the first page of its map. */
const [DIRECT, MAPPED] = [7, 1024]
const HOLES = "/open/holes"
const FIRST_NAME = "/open/first"
const LONGEST_NAME = 255
/** A small system, which is soon full. */
const [PAGES, PROCESSES, FILES] = [256, 64, 200]
/** The number of a device that nobody knows. */
const NO_DRIVER = 1 << 20
/** For `stat` of a link, and not of what it leads to. */
const ITSELF = 0

/** The close commits but control never returns to Starting. */
function interruptedClose(files: OpenPrograms, interruption: Error): OpenPrograms {
  let first = true
  return {
    now: files.now.bind(files),
    read: files.read.bind(files),
    keep: files.keep.bind(files),
    close(slot, handle, by) {
      files.close(slot, handle, by)
      if (!first) return
      first = false
      throw interruption
    },
  }
}

/** Names until there is no room for another one, all of the same file. */
function fillWithNames(h: Hand): number {
  close(h, open(h, FIRST_NAME, Open.CREAT))
  let count = 0
  while (link(h, FIRST_NAME, `/open/${count}`) === 0) count++
  return count
}

export const fileCases: Cases = {
  "a file gets another name while no new one has room"(f) {
    const h = new Hand(false).with(makeWorld(false, PAGES, PROCESSES, FILES))
    const count = fillWithNames(h)
    f.isTrue("there are names", count > FILES)
    const longest = (letter: string): string => `/open/${letter.repeat(LONGEST_NAME)}`
    f.equal("as short a one", rename(h, "/open/3", "/open/moved"), 0)
    // It would take the rows that the next one needs.
    f.equal("a longer one", rename(h, "/open/moved", longest("a")), Errno.NOSPC)
    f.equal("the old one stays", rename(h, "/open/moved", "/open/3"), 0)
    // The longest name takes five rows more than this one.
    for (let name = 4; name < 9; name++) f.equal("unlink", unlink(h, `/open/${name}`), 0)
    f.equal("a longer one with room", rename(h, "/open/3", longest("a")), 0)
    f.equal("one too many", link(h, FIRST_NAME, "/open/too-many"), Errno.NOSPC)
    f.equal("as long a one", rename(h, longest("a"), longest("b")), 0)
    f.equal("a shorter one", rename(h, longest("b"), "/open/again"), 0)
    f.equal("a new one for that", link(h, FIRST_NAME, "/open/one-more"), 0)
    f.isWhole(h)
  },
  "a named FIFO keeps the mode and times set through its open ends"(f) {
    const h = new Hand(false)
    makeFifo(h.world)
    const reader = openAs(h, FIFO, Rights.READ, FdFlag.NONBLOCK)
    const writer = openAs(h, FIFO, Rights.WRITE)
    f.isTrue("both ends opened", reader >= 0 && writer >= 0)
    const program = new Program(h)
    f.equal("fchmod", program.fchmod(reader, 0o640), 0)
    f.equal("futimens", setTimesOpen(h, writer), 0)
    f.equal("stat by name", program.stat(FIFO), 0)
    f.equal("mode", program.facts.mode, 0o640)
    f.equal("atime", program.fileTimes.accessed, 1_234_567_890_123n)
    f.equal("mtime", program.fileTimes.modified, 9_876_543_210_987n)
    f.equal("unlink", unlink(h, FIFO), 0)
    makeFifo(h.world)
    f.equal("change the old file", program.fchmod(writer, 0o610), 0)
    f.equal("other end", program.fstat(reader), 0)
    f.equal("mode of the old file", program.facts.mode, 0o610)
    f.equal("stat the replacement", program.stat(FIFO), 0)
    f.isTrue("the new file kept its own mode", program.facts.mode !== 0o610)
    isInRust(f, h, "fd_filestat_set_mode", "fd_filestat_set_times")
    f.isWhole(h)
  },
  "empty reads and positions on event and process descriptors"(f) {
    const h = new Hand(false)
    const program = new EventProgram(h)
    const epoll = program.epoll()!
    const event = program.eventfd(1)!
    const timer = program.timerfd(Clock.MONOTONIC)!
    const process = program.pidfd(h.task.pid)!
    for (const fd of [epoll, event, timer, process]) {
      program.list([BUFFER, 0])
      f.equal(`read no bytes from ${fd}`, program.read(fd), Errno.INVAL)
      program.list()
      f.equal(`readv with no buffers from ${fd}`, program.read(fd), 0)
    }
    const device = open(h, "/dev/null")
    const invalidOrigin = 99
    for (const fd of [epoll, event, timer, device]) {
      f.equal(`seek on ${fd}`, seek(h, fd, 55), 0)
      f.equal(`position of ${fd}`, moved(h), 0)
      f.equal(`invalid seek origin on ${fd}`, seek(h, fd, 55, invalidOrigin), Errno.INVAL)
    }
    program.list([BUFFER, 8])
    f.equal("pread on a pidfd", program.readAt(process, 0), Errno.INVAL)
    f.equal("the event is still there", program.read(event), 0)
    f.isWhole(h)
  },
  "retrying a program close leaves the next Worker's file open"(f) {
    const h = new Hand(false)
    const { task, world, other } = h
    const executable = "/bin/tool"
    const by = new Unfinished(task.slot)
    const start = new Starting(
      { executable, argv: NO_STRINGS, environ: NO_STRINGS },
      [executable],
      by,
    )
    const files = programsFor(world.calls)
    const interruption = new Error("interrupted after close")
    const opened = openedProgram(world.calls, files.open(task, executable, by))
    const contents = new StoredContents(
      interruptedClose(files, interruption),
      task.slot,
      opened,
      by,
    )
    const budget = new MemoryBudget(world.kernel, () => {})
    start.opens(new ProgramFile(contents, NO_ADAPTER, budget))
    try {
      start.close()
      throw new Error("the program close was not interrupted")
    } catch (error) {
      if (error !== interruption) throw error
    }
    f.isTrue("the interrupted start still has the file", start.file !== undefined)
    const next = programsFor(other.calls)
    const theirs = other.tasks[1]!
    const again = new Unfinished(theirs.slot)
    const reused = openedProgram(other.calls, next.open(theirs, executable, again))
    f.equal("the same handle", reused.handle, opened.handle)
    start.close()
    const now = next.now(theirs.slot, reused.handle)
    f.equal("the other Worker's file", typeof now === "number" ? now : now.key, reused.key)
    if (typeof now !== "number") next.close(theirs.slot, reused.handle, again)
    expectProgramClosed(other.calls, reused.handle)
    f.isWhole(h)
  },
  "an unsupported device has no driver to open"(f) {
    // TypeScript treats an unknown device as a source of zeros.
    const h = new Hand(false)
    const program = new Program(h)
    const path = "/open/unknown"
    const { root } = h.world
    root.device(path, NO_DRIVER)
    const { type, rdev } = root.look(path)
    f.equal("what it is", type, FT_CHAR)
    f.equal("which device it is", rdev, NO_DRIVER)
    f.equal("open", program.open(path), ENXIO)
    f.equal("only its name", program.open(path, 0, 0, Open.PATH), 0)
    f.isWhole(h)
  },
  "a hole takes no room"(f) {
    const h = new Hand(false)
    const fd = open(h, HOLES, Open.CREAT)
    const has = (when: string, pages: number): void => {
      for (const errno of [fstat(h, fd), stat(h, HOLES)]) {
        f.equal(`stat ${when}`, errno, 0)
        f.equal(`its blocks ${when}`, blocksOf(h), pages * PAGE_BLOCKS)
      }
    }
    const put = (page: number): void =>
      f.equal(`write page ${page}`, fillAt(h, fd, page * PAGE, 1), 0)
    f.equal("make it long", resize(h, fd, 16 * MEGABYTE), 0)
    has("without contents", 0)
    // The last place of the inode, and the first and the last ones of each kind of page that has places.
    const [first, second] = [DIRECT, DIRECT + MAPPED]
    const places = [
      0,
      DIRECT - 1,
      first,
      first + 1,
      second - 1,
      second,
      second + MAPPED - 1,
      second + MAPPED,
    ]
    places.forEach((page, i) => {
      put(page)
      has(`with page ${page}`, i + 1)
    })
    f.equal("cut it behind a page of the map", resize(h, fd, second * PAGE), 0)
    has("up to there", 5)
    f.equal("cut it in a page", resize(h, fd, (first + 1) * PAGE + 1), 0)
    has("with a part of that page", 4)
    f.equal("cut it to one byte", resize(h, fd, 1), 0)
    has("with one byte", 1)
    f.equal("close", close(h, fd), 0)
    f.isWhole(h)
  },
  "a page that only the disk has takes room, and a hole beside it none"(f) {
    const h = new Hand(true)
    const fd = open(h, HOLES, Open.CREAT)
    f.equal("write behind a hole", fillAt(h, fd, 2 * PAGE, PAGE), 0)
    const isThere = new ColdFile(h, HOLES, 2)
    f.isTrue("nobody asks for the page before", !isThere.isAsked)
    f.equal("stat", stat(h, HOLES), 0)
    f.equal("its blocks", blocksOf(h), PAGE_BLOCKS)
    f.isTrue("nobody asks for the page then", !isThere.isAsked)
  },
  "a link takes no room"(f) {
    const h = new Hand(false)
    f.equal("stat", stat(h, "/l1", ITSELF), 0)
    f.equal("its blocks", blocksOf(h), 0)
  },
  "nobody can ask for a right that isn't there, whether the file is there or not"(f) {
    const h = new Hand(false)
    for (const path of ["/etc/passwd", "/etc/missing"])
      for (const mode of [8, 15, -1])
        f.equal(`${path}, ${mode}`, access(h, path, mode), Errno.INVAL)
    f.equal("all that there are", access(h, "/bin/tool", 7), 0)
  },
}
