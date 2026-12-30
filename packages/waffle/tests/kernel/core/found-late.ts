/**
 * What comes to the descriptor of a call after that has looked there.
 *
 * A write of more bytes than the stage holds takes pages for them only when there is a file, and everything else goes over the stage in
 * several steps. So the call begins anew when it finds a file later. All of its bytes go to what it finds at last, and into a file as one
 * change. On Linux the call takes the open file once, at its start or when a handler has run, so the program can't tell the two apart.
 *
 * A file that grows waits for the disk when that is full, and keeps what is at the descriptor then. That can be only a name by now.
 * In a process of its own: `LAB_CORE=rust-loads bun packages/waffle/tests/kernel/core/found-late.ts [CASE...]`.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Device } from "../../../kernel/abi/file-calls.ts"
import { ESPIPE, FdFlag, Open, Signal, SignalMode } from "../../../kernel/abi/wire.ts"
import { Access, Errno, P } from "../../../kernel/tables/layout.ts"
import { Head } from "../../../kernel/tables/store.ts"
import { HostSignals } from "../host-signals.ts"
import { AT_CWD, stopClock } from "../world.ts"
import { atEachStep } from "./between.ts"
import { Core, coreNamed } from "./builds.ts"
import { CheckedCore } from "./checked.ts"
import { coreFile } from "./files.ts"
import { type Case, type Cases, type Findings, onWaits, runCases } from "./findings.ts"
import { BUFFER, Program } from "./program.ts"
import { secondThread } from "./relatives.ts"
import { chooseCore } from "./version.ts"

const [FIRST, SECOND, THIRD] = ["/open/first", "/open/second", "/open/third"] as const
const LINK = "/open/link"
const OWNER = 0
/** More than two steps over the stage, and less than a pipe holds. */
const LONG = 20_000
const PIPE_BYTES = 65536
/** A file on a full disk, and what it should be. */
const [SIZE, LONGER] = [40_000, 42_000] as const
const BOTH = (Access.Read | Access.Write) as Access
/** What a program's dispatcher answers after a handler with `SA_RESTART`. */
const RAN_AND_RESTARTS = 3
/** Each step has a byte of its own. */
const BYTES = 255

const calls = {
  write: (program: Program, fd: number) => program.write(fd),
  pwrite: (program: Program, fd: number) => program.writeAt(fd, 0),
} as const
type CallName = keyof typeof calls

/** What is at the descriptor first. */
interface First {
  readonly fd: number
  /** What it has got, unless nobody can tell. */
  readonly got: (() => Uint8Array) | undefined
  readonly hasNoPlaces?: boolean
}
type Opener = (h: Hand) => First
function openedAt({ world: { by }, task }: Hand, path: string): number {
  const fd = by.open(task, AT_CWD, path, true, 0, BOTH, 0, 0)
  if (fd < 0) throw new Error(`open ${path}: ${fd}`)
  return fd
}
const firsts: Readonly<Record<string, Opener>> = {
  "a pipe": ({ world: { by }, task }) => {
    const [from, fd] = by.pipe(task)
    if (by.setFlags(task, from, FdFlag.NONBLOCK) !== 0) throw new Error("the pipe would wait")
    const got = (): Uint8Array => {
      const into = new Uint8Array(PIPE_BYTES)
      return into.subarray(0, Math.max(0, by.read(task, from, into)))
    }
    return { fd, got, hasNoPlaces: true }
  },
  "a device": (h) => {
    h.world.root.device(FIRST, Device.NULL)
    return { fd: openedAt(h, FIRST), got: undefined }
  },
  "a file": (h) => {
    const { root } = h.world
    root.put(FIRST, new Uint8Array(), 0o666)
    return { fd: openedAt(h, FIRST), got: () => root.read(FIRST) }
  },
}
/** All of the bytes of one write, or nothing. */
function isAllOf(got: Uint8Array, byte: number): boolean {
  return got.length === LONG && got.every((each) => each === byte)
}
/** How many calls of this name went on to somebody else, since this program began. The build that ships has nobody who counts them. */
function missed({ world: { kernel } }: Hand, name: string): number {
  if (chosen === Core.RUST) return 0
  if (!(kernel.core instanceof CheckedCore)) throw new Error("nobody counts the calls")
  return kernel.core.tally.calls[name]!.missed
}

/**
 * At some step another thread puts a file there. Right after that it opens one more, which gets the row of what was there before. So a
 * look at the old row can find that nothing is open there, or already the wrong file.
 */
const race =
  (how: CallName, open: Opener): Case =>
  (f) => {
    // Only a volume that is saved counts its changes.
    const h = new Hand(true)
    const { kernel, root } = h.world
    for (const path of [SECOND, THIRD]) root.put(path, new Uint8Array(), 0o666)
    const { fd, got, hasNoPlaces } = open(h)
    const theirs = openedAt(h, SECOND)
    const row = kernel.file(h.task.slot, fd)
    const helper = secondThread(h)
    const seen = { first: 0, second: 0, reused: 0 }
    const replace = ({ world }: Hand): void => {
      if (world.by.dup(helper, theirs, fd, true, false) !== fd) throw new Error("dup2")
    }
    const reuse = ({ world }: Hand): void => {
      const third = world.by.open(helper, AT_CWD, THIRD, true, 0, BOTH, 0, 0)
      if (world.kernel.file(h.task.slot, third) === row) seen.reused++
    }
    const call = (step: number, position: (fd: number) => number): void => {
      const byte = 1 + (step % BYTES)
      const program = new Program(h)
      program.fill(byte, LONG)
      program.list([BUFFER, LONG])
      const before = h.head(Head.CHANGES)
      const errno = calls[how](program, fd)
      const changes = h.head(Head.CHANGES) - before
      const at = `step ${step}`
      f.equal(`${at}: left to somebody else`, missed(h, `fd_${how}`), 0)
      f.equal(`${at}: a file that the thread keeps`, kernel.proc(h.task.slot, P.Uses), 0)
      f.equal(`${at}: the third file`, root.read(THIRD).length, 0)
      const second = root.read(SECOND)
      const first = got?.()
      if (errno === ESPIPE && how === "pwrite" && hasNoPlaces) {
        seen.first++
        f.equal(`${at}: bytes of a call that failed`, second.length + first!.length, 0)
        return
      }
      f.equal(`${at}: errno`, errno, 0)
      f.equal(`${at}: how many`, program.moved, LONG)
      const isSecond = second.length > 0
      seen[isSecond ? "second" : "first"]++
      f.equal(
        `${at}: where the second one is`,
        position(theirs),
        isSecond && how === "write" ? LONG : 0,
      )
      if (isSecond) {
        f.isTrue(`${at}: the second one has only a part`, isAllOf(second, byte))
        f.equal(`${at}: changes`, changes, 1)
        f.equal(`${at}: bytes in the first one too`, first?.length ?? 0, 0)
      } else if (first) f.isTrue(`${at}: nobody has the bytes`, isAllOf(first, byte))
    }
    atEachStep(how, h, OWNER, replace, call, reuse)
    for (const [what, times] of Object.entries(seen)) f.isTrue(`never: ${what}`, times > 0)
  }

/**
 * The disk had no room, and something has changed since. So a file can only grow once that is saved. At some step another thread puts a
 * link there that `O_PATH` has opened. The call changes the file or says that this one has no size, whichever it finds.
 */
const grows: Case = (f) => {
  const h = new Hand(true)
  const { root, store } = h.world
  root.put(FIRST, new Uint8Array(SIZE), 0o666)
  root.symlink(SECOND, LINK)
  const fd = openedAt(h, FIRST)
  const name = h.open(LINK, { flags: Open.PATH, nofollow: true })
  if (name < 0) throw new Error(`open ${LINK}: ${name}`)
  const helper = secondThread(h)
  store[Head.FULL] = Errno.NOSPC
  store[Head.FULL_AT] = store[Head.CHANGES]! - 1
  const seen = { grown: 0, refused: 0, "refused after a wait": 0 }
  const replace = ({ world }: Hand): void => {
    if (world.by.dup(helper, name, fd, true, false) !== fd) throw new Error("dup2")
  }
  const save = (): void => {
    const { kernel, store: w } = h.world
    w[Head.FULL] = 0
    w[Head.SYNC_DONE] = w[Head.SYNC_WANT]!
    kernel.wakeDiskWaiters()
  }
  atEachStep("ftruncate", h, OWNER, replace, (step) => {
    const program = new Program(h)
    const waits = onWaits(program, save)
    const errno = program.resize(fd, LONGER)
    const at = `step ${step}`
    const isRefused = errno === Errno.BADF
    f.equal(`${at}: errno`, errno, isRefused ? Errno.BADF : 0)
    f.equal(`${at}: the size`, root.look(FIRST).size, isRefused ? SIZE : LONGER)
    f.equal(`${at}: left to somebody else`, missed(h, "fd_filestat_set_size"), 0)
    f.equal(`${at}: a file that the thread keeps`, h.world.kernel.proc(h.task.slot, P.Uses), 0)
    seen[isRefused ? "refused" : "grown"]++
    if (isRefused && waits() > 0) seen["refused after a wait"]++
  })
  for (const [what, times] of Object.entries(seen)) f.isTrue(`never: ${what}`, times > 0)
}

/** The pipe is full. The handler of a signal puts a file in its place, and then the call begins anew by itself. */
const handled =
  (isThreaded: boolean): Case =>
  (f: Findings) => {
    const h = new Hand(false)
    const { by, kernel, root, signals } = h.world
    const { fd, got } = firsts["a pipe"]!(h)
    f.equal("the pipe is full", by.write(h.task, fd, new Uint8Array(PIPE_BYTES)), PIPE_BYTES)
    root.put(SECOND, new Uint8Array(), 0o666)
    const theirs = openedAt(h, SECOND)
    if (isThreaded) secondThread(h)
    const program = new Program(h)
    program.fill(BYTES, LONG)
    program.list([BUFFER, LONG])
    by.setSignal(h.task, Signal.INT, SignalMode.HANDLE)
    let ran = 0
    program.place.seat.dispatch = () => {
      if (signals.claimSignal(h.task.slot) !== Signal.INT) return 0
      ran++
      f.equal("dup2", by.dup(h.task, theirs, fd, true, false), fd)
      return RAN_AND_RESTARTS
    }
    const waits = onWaits(program, () => void new HostSignals(kernel).kill(h.task.pid, Signal.INT))
    f.equal("write", program.write(fd), 0)
    f.equal("how many", program.moved, LONG)
    f.equal("handlers that ran", ran, 1)
    f.equal("waits", waits(), 1)
    f.equal("left to somebody else", missed(h, "fd_write"), 0)
    f.isTrue("the file has all of it", isAllOf(root.read(SECOND), BYTES))
    f.equal("in the pipe", got!().length, PIPE_BYTES)
    f.equal("a file that the thread keeps", kernel.proc(h.task.slot, P.Uses), 0)
    f.isWhole(h)
  }

const writes: Cases = Object.fromEntries(
  (Object.keys(calls) as CallName[]).flatMap((how) =>
    Object.entries(firsts).map(([name, open]) => [
      `another thread puts a file in the place of ${name} at each step of a ${how}`,
      race(how, open),
    ]),
  ),
)
const races: Cases = {
  ...writes,
  "another thread puts only a name in the place of a file that grows on a full disk": grows,
}
const handlers: Cases = {
  "a handler puts a file in the place of a full pipe": handled(false),
  "a handler puts a file in the place of a full pipe, and there are two threads": handled(true),
}

const chosen = coreNamed(process.env.LAB_CORE)
stopClock()
await chooseCore(chosen, coreFile)
// Nobody can come in between in the build that ships.
await runCases({ ...handlers, ...races }, (name) => chosen === Core.RUST && name in races)
