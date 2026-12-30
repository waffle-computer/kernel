/**
 * What has no name of its own, opened by the link of its descriptor in `/proc`, and the devices of random bytes. The answers are
 * those of Linux, which `tests/programs/descriptors/itself.c` asks. Here are those for other users, and what the tables say then.
 * In a process of its own: `LAB_CORE=rust bun packages/waffle/tests/kernel/core/proc-itself.ts [CASE...]`.
 */
import { still } from "./still-clock.ts"
import { setProcessWord } from "../processes.ts"
import {
  ENXIO,
  FdFlag,
  FT_CHAR,
  Open,
  RIGHT_READ,
  RIGHT_WRITE,
  SetTime,
} from "../../../kernel/abi/wire.ts"
import { Device, DupFlag } from "../../../kernel/abi/file-calls.ts"
import { Head } from "../../../kernel/tables/store.ts"
import { Change, ALL_CHANGES, Bit } from "../../../kernel/tables/watches.ts"
import { Flag } from "../../../kernel/tables/events.ts"
import { PtyFlag } from "../../../kernel/tables/termios.ts"
import { Errno, F, P } from "../../../kernel/tables/layout.ts"
import { clock, stopClock } from "../world.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Core, coreNamed } from "./builds.ts"
import { eventsOf } from "./eventful.ts"
import { coreFile } from "./files.ts"
import { type Case, type Findings, isInRust, runCases } from "./findings.ts"
import { GROUP, nameOf, OTHERS, Piped, USER } from "./piped.ts"
import { BUFFER, OUT, Program } from "./program.ts"
import {
  bytesOf,
  closesAtExec,
  fstat,
  moved,
  ownerOf,
  read,
  readAt,
  setTimes,
  setTimesOpen,
  socketPair,
} from "./programs.ts"
import { childOf, secondThread } from "./relatives.ts"
import { chooseCore } from "./version.ts"
import { auditWatches } from "../audit/watches.ts"

const OPEN = "path_open_mode"
/** What one step of a read brings, and more than two of them. */
const [STEP, MANY] = [8192, 20_000]
/** So many bytes at the end of each step count, and so few kinds of them are not random. */
const [LAST, FEW] = [1000, 200]
/** The devices that a long read takes in several steps, and whether a step brought nothing else. */
const readInSteps = [
  ["/open/zero", Device.ZERO, (step: Uint8Array) => step.every((byte) => byte === 0)],
  ["/open/random", Device.RANDOM, (step: Uint8Array) => new Set(step).size > FEW],
  ["/open/urandom", Device.URANDOM, (step: Uint8Array) => new Set(step).size > FEW],
] as const

/** A process that opens what it has open already. */
class Itself extends Piped {
  /** The new descriptor, or the errno with a minus. */
  open(path: string, rights: number = RIGHT_READ, flags = 0, fdFlags = 0): number {
    const errno = this.program.open(path, rights, fdFlags, flags)!
    return errno === 0 ? this.program.opened! : -errno
  }
  word(fd: number, word: F): number {
    const { kernel } = this.h.world
    return kernel.fileWord(kernel.file(this.h.task.slot, fd), word)
  }
  /** Writes a letter, and the other end has it. */
  carries(what: string, from: number, to: number): void {
    const { f, program } = this
    program.bytes[BUFFER] = 65
    program.list([BUFFER, 1])
    f.equal(`${what}: write`, program.write(from), 0)
    program.bytes[BUFFER] = 0
    f.equal(`${what}: read`, program.read(to), 0)
    f.equal(what, program.bytes[BUFFER], 65)
  }
}

/** A name for a device, which `stat` then tells. */
function makeDevice(f: Findings, { world: { root } }: Hand, path: string, number: Device): void {
  root.device(path, number)
  const { type, rdev } = root.look(path)
  f.equal(`what ${path} is`, type, FT_CHAR)
  f.equal(`which device ${path} is`, rdev, number)
}

/**
 * In the turn that others have between two steps of a read, another thread gives the descriptor of the device to a file. All of the
 * read is of the device then, and nobody has read in the file.
 */
function replacedMeanwhile(
  f: Findings,
  how: string,
  make: (program: Program, fd: number) => number | undefined,
): void {
  const [LENGTH, FIRST, OTHERS] = [50_000, 9, 7]
  for (const [path, number, isOfDevice] of readInSteps) {
    const what = `${how} of ${path}`
    const h = new Hand(false)
    const { calls, root } = h.world
    const text = new Uint8Array(LENGTH).fill(OTHERS).fill(FIRST, 0, 1)
    makeDevice(f, h, path, number)
    root.put("/open/file", text, 0o666)
    const [program, other] = [new Program(h), new Program(h)]
    other.by = secondThread(h)
    const [fd, file] = [h.open(path), h.open("/open/file")]
    let turns = 0
    calls.tick = () => {
      if (turns++ === 0) f.equal("dup2", other.dup(file, fd, DupFlag.EXACT), 0)
      return 0
    }
    program.list([BUFFER, LENGTH])
    program.budget.value = 2
    f.equal(what, make(program, fd), 0)
    f.equal(`${what}: others had a turn`, turns > 0, true)
    f.equal(`${what}: how much`, program.moved, LENGTH)
    for (let from = 0; from < LENGTH; from += STEP) {
      const step = program.bytes.slice(BUFFER + from, BUFFER + Math.min(from + STEP, LENGTH))
      f.isTrue(`${what}: what comes at ${from} is of the device`, isOfDevice(step))
    }
    program.list([BUFFER, 1])
    f.equal("the next read", program.read(fd), 0)
    f.equal("is of the file, from its beginning", program.bytes[BUFFER], FIRST)
    f.equal("all of the file", Bun.hash(root.read("/open/file")), Bun.hash(text))
    isInRust(f, h, "fd_read", "fd_pread")
    f.isWhole(h)
  }
}

const cases: Readonly<Record<string, Case>> = {
  "each end of a pipe leads to both, and the new one is another open file"(f) {
    const all = new Itself(f)
    const { h, program } = all
    for (const [name, end] of [
      ["the end to read", all.reads],
      ["the end to write", all.writes],
    ] as const) {
      const reads = all.open(nameOf(end), RIGHT_READ, Open.CLOEXEC)
      const writes = all.open(nameOf(end), RIGHT_WRITE, Open.TRUNC | Open.CREAT, FdFlag.NONBLOCK)
      all.carries(`${name}: from the new one`, writes, all.reads)
      all.carries(`${name}: to the new one`, all.writes, reads)
      f.equal(
        `${name}: closes with exec`,
        [reads, writes].map((fd) => closesAtExec(h, fd)).join(),
        "1,0",
      )
      f.equal(`${name}: its flags`, all.word(end, F.Flags) & FdFlag.NONBLOCK, 0)
      f.equal(
        `${name}: the flags of the new one`,
        all.word(writes, F.Flags) & FdFlag.NONBLOCK,
        FdFlag.NONBLOCK,
      )
      f.equal("fstat", fstat(h, reads), 0)
      f.equal(`${name}: whose it is`, ownerOf(h), `${USER},${GROUP}`)
      for (const fd of [reads, writes]) f.equal("close", program.close(fd), 0)
    }
    all.carries("the first two, as before", all.writes, all.reads)
    isInRust(f, h, OPEN)
    f.isWhole(h)
  },
  "only the owner of a pipe opens it, and root"(f) {
    const all = new Itself(f)
    const { h, reads, writes } = all
    // It still has both descriptors, and its links lead somewhere for itself.
    for (const [uid, gid, answer] of [
      [OTHERS, GROUP, Errno.ACCES],
      [USER, GROUP + 1, 0],
      [0, 0, 0],
    ] as const) {
      all.become(uid, gid)
      const opened = [reads, writes].flatMap((fd) =>
        [RIGHT_READ, RIGHT_WRITE].map((rights) => all.open(nameOf(fd), rights)),
      )
      const answers = opened.map((fd) => Math.min(fd, 0))
      f.equal(
        `${uid}:${gid} opens both ends for both`,
        answers.join(),
        Array(4).fill(-answer).join(),
      )
      for (const fd of opened.filter((each) => each >= 0)) {
        f.equal("fstat", fstat(h, fd), 0)
        f.equal("whose it is", ownerOf(h), `${USER},${GROUP}`)
      }
    }
    isInRust(f, h, OPEN)
    f.isWhole(h)
  },
  "statfs follows an open descriptor in proc even when only the child has it"(f) {
    const { h, program, reads } = new Itself(f)
    const child = childOf(h, h.task)
    const path = nameOf(reads, child.pid)
    const kind = (): number => program.view.getUint32(BUFFER, true)
    f.equal("pipe", program.statfs(reads), 0)
    const pipe = kind()
    f.equal("close", program.close(reads), 0)
    f.equal("link", program.statfs(path, 0), 0)
    f.equal("procfs", kind(), 0x9fa0)
    f.equal("follow", program.statfs(path), 0)
    f.equal("pipefs", kind(), pipe)
    h.world.processes.end(child.slot, 0)
    f.equal("gone", program.statfs(path), Errno.NOENT)
    isInRust(f, h, "path_statfs", "fd_statfs")
    f.isWhole(h)
  },
  "a pipe of another process opens like an own one"(f) {
    const all = new Itself(f)
    const { h, program } = all
    const child = childOf(h, h.task)
    // The child has both ends, and the parent none.
    for (const fd of [all.reads, all.writes]) f.equal("close", program.close(fd), 0)
    const writes = all.open(nameOf(all.reads, child.pid), RIGHT_WRITE)
    const reads = all.open(nameOf(all.writes, child.pid), RIGHT_READ)
    all.carries("a pipe of the child", writes, reads)
    h.world.processes.end(child.slot, 0)
    all.carries("after its end", writes, reads)
    isInRust(f, h, OPEN)
    f.isWhole(h)
  },
  "a new end keeps the pipe open, and the last one closes it"(f) {
    const all = new Itself(f)
    const { h, program, reads } = all
    const writes = all.open(nameOf(reads), RIGHT_WRITE)
    f.equal("close the old one", program.close(all.writes), 0)
    all.carries("without the old one", writes, reads)
    f.equal("close the new one", program.close(writes), 0)
    program.list([BUFFER, 1])
    f.equal("read", program.read(reads), 0)
    f.equal("the end", program.moved, 0)
    f.isWhole(h)
  },
  "what has no other end to give says why, also to root"(f) {
    const all = new Itself(f)
    const { h, program, reads, writes } = all
    f.equal("socketpair", socketPair(h), 0)
    const sockets = [writes + 1, writes + 2]
    const event = program.eventfd(1)!
    for (const [uid, refusal] of [
      [USER, Errno.ACCES],
      [0, ENXIO],
    ] as const) {
      all.become(uid, GROUP)
      for (const rights of [RIGHT_READ, RIGHT_WRITE]) {
        f.equal(`${uid}: an eventfd`, all.open(nameOf(event), rights), -refusal)
        for (const fd of sockets) f.equal(`${uid}: a socket`, all.open(nameOf(fd), rights), -ENXIO)
      }
      for (const fd of [reads, event, ...sockets])
        f.equal(
          `${uid}: as a directory`,
          all.open(nameOf(fd), RIGHT_READ, Open.DIRECTORY),
          -Errno.NOTDIR,
        )
    }
    f.equal("a pipe for both ways", all.open(nameOf(reads), RIGHT_READ | RIGHT_WRITE), -Errno.ACCES)
    isInRust(f, h, OPEN)
    f.isWhole(h)
  },
  "with O_PATH the descriptor is for the very same open file"(f) {
    const all = new Itself(f)
    const { h, reads } = all
    const { kernel } = h.world
    const same = all.open(nameOf(reads), 0, Open.PATH)
    const closing = all.open(nameOf(reads), 0, Open.PATH | Open.CLOEXEC)
    f.equal("closes with exec", [same, closing].map((fd) => closesAtExec(h, fd)).join(), "0,1")
    f.equal("its open file", kernel.file(h.task.slot, same), kernel.file(h.task.slot, reads))
    f.equal("how many have it", all.word(reads, F.Refs), 3)
    isInRust(f, h, OPEN)
    f.isWhole(h)
  },
  "the pipe import without flags creates the same private pipe as pipe2"(f) {
    const h = new Hand(false)
    h.addProc()
    const program = new Program(h)
    f.equal("pipe", program.pipeWithoutFlags(), 0)
    const fd = program.view.getInt32(OUT, true)
    f.equal("fstat", program.fstat(fd), 0)
    f.equal("private", program.facts.mode, 0o600)
    f.isTrue("creation time", program.fileTimes.changed > 0n)
    f.equal("close on exec", closesAtExec(h, fd), 0)
    f.isWhole(h)
  },
  "the mode of a pipe belongs to both ends and follows the descriptor link"(f) {
    const all = new Itself(f)
    const { h, program, reads, writes } = all
    f.equal("initial mode", program.fstat(reads), 0)
    f.equal("private", program.facts.mode, 0o600)
    const before = program.fileTimes
    f.equal("fchmod", program.fchmod(writes, 0o640), 0)
    f.equal("stat by link", program.stat(nameOf(reads)), 0)
    f.equal("group can read", program.facts.mode, 0o640)
    f.isTrue("ctime advances", program.fileTimes.changed > before.changed)
    f.equal("mtime stays", program.fileTimes.modified, before.modified)
    f.equal("chmod by link", program.chmod(nameOf(reads), 0o620), 0)
    all.become(OTHERS, GROUP)
    f.equal("not the owner", program.fchmod(reads, 0o777), Errno.PERM)
    f.equal("through the link", program.chmod(nameOf(writes), 0o777), Errno.PERM)
    f.equal("other end", program.fstat(writes), 0)
    f.equal("group can write", program.facts.mode, 0o620)
    f.equal("cannot reopen to read", all.open(nameOf(writes)), -Errno.ACCES)
    f.isTrue("can reopen to write", all.open(nameOf(reads), RIGHT_WRITE) >= 0)
    f.isWhole(h)
  },
  "the times of a pipe are shared and ordinary transfers leave them alone"(f) {
    const all = new Itself(f)
    const { h, program, reads, writes } = all
    f.equal("fstat", program.fstat(writes), 0)
    const first = program.fileTimes
    f.isTrue("a creation time", first.changed > 0n)
    f.equal("accessed at creation", first.accessed, first.changed)
    f.equal("modified at creation", first.modified, first.changed)
    f.equal("futimens", setTimesOpen(h, reads, SetTime.ATIME), 0)
    f.equal("other end", program.fstat(writes), 0)
    f.equal("mtime stays", program.fileTimes.modified, first.modified)
    f.equal("utimensat", setTimes(h, nameOf(writes), SetTime.MTIME), 0)
    f.equal("first end", program.fstat(reads), 0)
    const set = program.fileTimes
    f.equal("atime", set.accessed, 1_234_567_890_123n)
    f.equal("mtime", set.modified, 9_876_543_210_987n)
    f.isTrue("ctime advances", set.changed > first.changed)
    all.carries("ordinary I/O", writes, reads)
    f.equal("stat through the link", program.stat(nameOf(writes)), 0)
    f.equal("atime stays", program.fileTimes.accessed, set.accessed)
    f.equal("mtime stays", program.fileTimes.modified, set.modified)
    f.equal("ctime stays", program.fileTimes.changed, set.changed)
    const now = SetTime.ATIME_NOW | SetTime.MTIME_NOW
    all.become(OTHERS, GROUP)
    f.equal("not the owner", setTimesOpen(h, writes), Errno.PERM)
    f.equal("no write permission", setTimesOpen(h, writes, now), Errno.ACCES)
    all.become(USER, GROUP)
    f.equal("let the group write", program.fchmod(reads, 0o620), 0)
    all.become(OTHERS, GROUP)
    f.equal("both now", setTimesOpen(h, writes, now), 0)
    f.equal("fstat again", program.fstat(reads), 0)
    f.isTrue("new times", program.fileTimes.changed > set.changed)
    f.equal("both changed", program.fileTimes.accessed, program.fileTimes.modified)
    f.isWhole(h)
  },
  "the mode of a terminal changes by the link of its descriptor, and no other one"(f) {
    const all = new Itself(f)
    const { h, program } = all
    const [master, side] = program.terminal(PtyFlag.NOCTTY)
    const modeOf = (fd: number): string => {
      f.equal("fstat", program.fstat(fd), 0)
      return program.facts.mode.toString(8)
    }
    f.equal("by its owner", program.chmod(nameOf(side), 0o600), 0)
    f.equal("the mode", modeOf(side), "600")
    const before = modeOf(master)
    f.equal("of the other side", program.chmod(nameOf(master), 0o640), Errno.PERM)
    f.equal("which stays", modeOf(master), before)
    all.become(OTHERS, GROUP)
    f.equal("by somebody else", program.chmod(nameOf(side), 0o666), Errno.PERM)
    f.equal("the mode afterwards", modeOf(side), "600")
    isInRust(f, h, "path_filestat_set_mode")
    f.isWhole(h)
  },
  "a watch on what has no row in the store says nothing, and goes again"(f) {
    const all = new Itself(f)
    const { h, program, reads } = all
    const { words, at } = h.world
    eventsOf(h.world)
    const fd = program.inotify(Flag.NONBLOCK)!
    const paths = ["/proc/self/status", "/proc/self", nameOf(reads)]
    const numbers = [1, 2, 3]
    const each = (mask: number): string =>
      paths.map((path) => program.observe(fd, path, mask)).join()
    f.equal("the first time", each(ALL_CHANGES), numbers.join())
    f.equal("the second time", each(Change.READ), numbers.join())
    f.equal(
      "only directories",
      each(Change.READ | Bit.ONLYDIR),
      [-Errno.NOTDIR, 2, -Errno.NOTDIR].join(),
    )
    f.equal("the rows", auditWatches(h.world.kernel).join("; "), "")
    all.become(OTHERS, GROUP)
    f.equal(
      "a pipe of somebody else",
      program.observe(fd, nameOf(reads), Change.READ),
      -Errno.ACCES,
    )
    all.become(USER, GROUP)
    const status = all.open("/proc/self/status")
    f.equal("read", read(h, status, 1), 0)
    f.equal("nothing is told", program.news(fd), Errno.AGAIN)
    for (const number of numbers) f.equal("forget", program.forget(fd, number), 0)
    f.equal("they have gone", program.news(fd), numbers.map((one) => `${one}:8000`).join(", "))
    f.equal("nobody wants to hear", words[at.base + Head.WATCHED], 0)
    f.equal("the rows afterwards", auditWatches(h.world.kernel).join("; "), "")
    isInRust(f, h, "inotify_add_watch", "inotify_rm_watch")
    f.isWhole(h)
  },
  "a full table makes no end"(f) {
    const all = new Itself(f)
    const { h, program, reads, writes } = all
    setProcessWord(h.world.kernel, h.task.slot, P.FileLimit, Math.max(reads, writes) + 1)
    f.equal("open", all.open(nameOf(reads), RIGHT_WRITE), -Errno.MFILE)
    f.equal("close", program.close(writes), 0)
    program.list([BUFFER, 1])
    f.equal("read", program.read(reads), 0)
    f.equal("nobody else writes", program.moved, 0)
    f.isWhole(h)
  },
  "a device of random bytes fills all that is asked for"(f) {
    const { h } = new Itself(f)
    const ends = new Set<string>()
    for (const [path, number] of [
      ["/open/random", Device.RANDOM],
      ["/open/urandom", Device.URANDOM],
    ] as const) {
      makeDevice(f, h, path, number)
      const fd = h.open(path)
      for (const [how, reads] of [
        ["read", () => read(h, fd, MANY)],
        ["pread", () => readAt(h, fd, 5, MANY)],
      ] as const) {
        f.equal(`${how} of ${path}`, reads(), 0)
        f.equal("how many", moved(h), MANY)
        for (const end of [STEP, 2 * STEP, MANY]) {
          const last = bytesOf(h).subarray(end - LAST, end)
          f.isTrue(`${how} of ${path} fills all until ${end}`, new Set(last).size > FEW)
          f.isTrue("with others than before", !ends.has(last.join()))
          ends.add(last.join())
        }
      }
    }
    isInRust(f, h, "fd_read", "fd_pread")
    f.isWhole(h)
  },
  "a long read stays with its device when another thread puts a file there": (f) =>
    replacedMeanwhile(f, "read", (program, fd) => program.read(fd)),
  "and so does one at a place": (f) =>
    replacedMeanwhile(f, "pread", (program, fd) => program.readAt(fd, 0)),
}

stopClock()
still.now = () => clock.now
await chooseCore(process.env.LAB_CORE, coreFile)
const isOld = coreNamed(process.env.LAB_CORE) === Core.TYPESCRIPT
await runCases(cases, () => isOld)
