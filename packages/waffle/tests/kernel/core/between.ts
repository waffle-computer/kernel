/**
 * Somebody else changes a file, or reads on in it, at every step of a read, and reads it at every step of a write. The bytes must
 * come from one state of the file, and of two processes with one position no two may get the same bytes. A number that another
 * thread gives to a second file always stands for one of the two. It takes the build that pauses before loads too. The TypeScript has
 * no such pauses.
 */
import { makeTask, type Task } from "../../../kernel/worker/task/task.ts"
import { Message } from "../../../kernel/abi/socket-wire.ts"
import { ENOTSOCK, Open, Whence } from "../../../kernel/abi/wire.ts"
import { Device, DupFlag } from "../../../kernel/abi/file-calls.ts"
import { HandleField, InodeField, PAGE, STEP_PAGES, Head } from "../../../kernel/tables/store.ts"
import { Flag } from "../../../kernel/tables/events.ts"
import { Domain, SocketType } from "../../../kernel/tables/sockets.ts"
import { PtyFlag } from "../../../kernel/tables/termios.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import type { PartResult } from "../../../../../lab/combined/core/parts.ts"
import { THREAD_OVER, Errno, F, FileKind, NONE, P } from "../../../kernel/tables/layout.ts"
import { areAlike, copyOf, restore, tablesOf } from "../compared-tables.ts"
import { broken, newProgramMemory, newWorker, newWorkerWith, OTHER, WORKER } from "../world.ts"
import { makeFifo } from "./added.ts"
import { CheckedCore } from "./checked.ts"
import { coldWrites } from "./cold-writes.ts"
import { EventProgram } from "./eventful-program.ts"
import { fileLookups } from "./file-lookups.ts"
import { ColdFile } from "./cold-file.ts"
import { Image, programOf } from "./image.ts"
import { hasDeleted } from "./last-close.ts"
import { movedDatagrams } from "./moved-datagrams.ts"
import { BUFFER, emptyMemory, OUT, PROGRAM_PAGES, Program } from "./program.ts"
import {
  besideBlocks,
  blocksOf,
  bytesOf,
  close,
  dupTo,
  fillAt,
  fstat,
  netWith,
  openAs,
  read,
  readAt,
  rename,
  Rights,
  seek,
  setTimes,
  symlink,
  truncate,
  unlink,
  write,
} from "./programs.ts"
import { inet, RESULT, SOCKET_IMPORTS } from "./socket-steps.ts"
import { secondThread } from "./talker.ts"
import { tallies } from "./version.ts"
import "./with-terminals.ts"

const [PATH, THIRD] = ["/open/read", "/open/third"]
const [OWN, SPARE] = [0, 1] as const
const LENGTH = 40_000
const WANTED = 5000
/** More than one step of the module brings, and what it brings. */
const LONG = 20_000
const STEP = 8192
const SHORT = 100
/** So many values a byte can have. Of `STEP` random ones, each comes about 32 times, and never this often. */
const [BYTES, MOST_OF_ONE] = [256, 120]
const WORD = Uint32Array.BYTES_PER_ELEMENT
const THEIRS = 3000
const MOST_STEPS = 100_000
/** The memory of a program that has a place for each answer about a socket. */
const SOCKET_PAGES = 8
/** Each word says where it is, and `kind` whose it is. */
function text(kind: number, length = LENGTH): Uint8Array {
  return new Uint8Array(
    Uint32Array.from({ length: Math.ceil(length / 4) }, (_, i) => (i << 8) | kind).buffer,
    0,
    length,
  )
}
enum Kind {
  Old = 1,
  New = 2,
  Foreign = 3,
}
const has = (got: Uint8Array, want: Uint8Array): boolean =>
  got.length === want.length && got.every((byte, i) => byte === want[i])

/** What the other one does, and what the reader may have got then. */
interface Act {
  readonly wanted?: number
  prepare?(h: Hand): Task
  act(other: Hand, child: Task | undefined): Uint8Array | undefined
  right(got: Uint8Array, theirs: Uint8Array | undefined): boolean
}
function fill(h: Hand, path: string, content: Uint8Array): void {
  const fd = h.open(path, { flags: Open.CREAT | Open.TRUNC, write: true })
  const written = fd < 0 ? fd : h.world.by.write(h.task, fd, content)
  if (written !== content.length) throw new Error(`${path}: ${written}`)
  if (h.world.five.close(fd) !== 0) throw new Error(`${path} stays open`)
  hasSize(h, path, content.length)
}
/** Whatever the call of somebody in the middle has said, the file has to be as it was to become. */
function hasSize(h: Hand, path: string, size: number): void {
  const { size: found } = h.look(path)
  if (found !== size) throw new Error(`${path} has ${found} bytes instead of ${size}`)
}
/** Another thread puts its open file `from` at the number `to` too. Answers the row that was there. */
function putAt({ world: { by, kernel } }: Hand, helper: Task, from: number, to: number): number {
  const before = kernel.file(helper.home, to)
  if (by.dup(helper, from, to, true, false) !== to) throw new Error("it stays")
  const [now, wanted] = [kernel.file(helper.home, to), kernel.file(helper.home, from)]
  if (now === before || now !== wanted) throw new Error(`row ${now} is there instead of ${wanted}`)
  return before
}
/** The other thread puts one open file in the place of another one that is open nowhere else. */
class Replacing {
  private row: number = NONE
  private isAudited = false
  constructor(
    private readonly h: Hand,
    private readonly helper: Task,
    private readonly from: number,
    private readonly to: number,
  ) {}
  readonly act = (other: Hand): void => {
    this.row = putAt(other, this.helper, this.from, this.to)
  }
  /** Once the call is over nobody has the first one any more, and all that it had is free. Answers what is wrong. */
  check(): string | undefined {
    const { row, h } = this
    if (row === NONE) return undefined
    this.row = NONE
    const { kernel } = h.world
    if (kernel.fileWord(row, F.Kind) !== FileKind.Free) return "the first one stays open"
    if (this.isAudited) return undefined
    this.isAudited = true
    return broken(h.world)[0]
  }
}
/** What both get lies behind each other in the file, and the reader gets all that it wants. */
function readOn(wanted: number): Act {
  const whole = text(Kind.Old)
  const isInOrder = (first: Uint8Array, second: Uint8Array): boolean =>
    has(first, whole.subarray(0, first.length)) &&
    has(second, whole.subarray(first.length, first.length + second.length))
  return {
    wanted,
    prepare: (h) => {
      const slot = h.world.processes.fork(h.task.slot)
      return makeTask(slot, h.world.kernel.proc(slot, P.Pid))
    },
    act: (other, child) => {
      const into = new Uint8Array(THEIRS)
      const count = other.world.by.read(child!, OWN, into)
      if (count !== THEIRS) throw new Error(`the child reads ${count} bytes`)
      return into
    },
    right: (got, theirs = new Uint8Array()) =>
      got.length === wanted && (isInOrder(got, theirs) || isInOrder(theirs, got)),
  }
}
const acts: Readonly<Record<string, Act>> = {
  "write it anew": {
    act: (other) => void fill(other, PATH, text(Kind.New)),
    right: (got) => has(got, text(Kind.Old, WANTED)) || has(got, text(Kind.New, WANTED)),
  },
  "make it shorter, and give its pages to another file": {
    act: (other) => {
      fill(other, PATH, text(Kind.New, SHORT))
      fill(other, "/open/foreign", text(Kind.Foreign))
    },
    right: (got) => has(got, text(Kind.Old, WANTED)) || has(got, text(Kind.New, SHORT)),
  },
  "read on in it": readOn(WANTED),
  "read on in it during a long read": readOn(LONG),
}

/**
 * Makes the call again and again, and each time somebody else acts one step later in it. Answers how many steps there are, and at
 * how many of them the other one could act. While somebody has the lock, it would wait. `act` hears whether the call has had the
 * lock already, and `next` comes one step after it.
 */
export function atEachStep(
  name: string,
  hand: Hand,
  user: number,
  act: (other: Hand, hadLock: boolean) => void,
  call: (step: number, position: (fd: number) => number) => void,
  next?: (other: Hand) => void,
): string {
  const {
    kernel: { memory, words },
    at,
    tasks,
  } = hand.world
  // Read the position through the original Worker. A stepped seek could run the other program in the middle of the check.
  const { by } = hand.world
  const position = (fd: number): number => by.seek(hand.task, fd, 0, Whence.CUR)
  const live = tablesOf(hand.world)
  const before = copyOf(live)
  const lock = at.base + Head.LOCK
  // Made once: a new memory at each step takes ten times as long as the step.
  const theirs = newProgramMemory()
  const other = new Hand(false)
  const tallied = tallies.length
  let done = 0
  for (let step = 0; step < MOST_STEPS; step++) {
    // Nobody asks for those of the steps before, and all of them together slow the engine down.
    tallies.length = tallied
    restore(live, before)
    other.with(newWorkerWith(theirs, memory, at, OTHER, tasks)).as(SPARE)
    let left = step
    let hadLock = false
    let pending: typeof next
    const world = newWorker(memory, at, WORKER, tasks, () => {
      const now = left-- === 0
      if (words[lock] !== 0) {
        hadLock = true
        return
      }
      if (pending) {
        pending(other)
        pending = undefined
      }
      if (!now) return
      done++
      // A look at everything takes long, and the first time nothing of it can have happened before.
      const unchanged = done === 1 ? copyOf(live) : undefined
      act(other, hadLock)
      if (unchanged && areAlike(live, unchanged))
        throw new Error(`${name}: nothing came in between`)
      pending = next
    })
    hand.with(world).as(user)
    call(step, position)
    if (left < 0) continue
    if (done === 0) throw new Error(`${name}: nobody ever came in between`)
    const wrong = hand.wrong.concat(other.wrong)
    if (wrong.length > 0) throw new Error(`${name}: ${wrong.slice(0, 3).join("; ")}`)
    return `${name}: ${step} steps, ${done} times in between`
  }
  throw new Error(`${name}: it never ends`)
}
function tryAct(
  name: string,
  { wanted = WANTED, prepare, act, right }: Act,
  bad: string[],
): string {
  const hand = new Hand(false)
  fill(hand, PATH, text(Kind.Old))
  hand.chmod(PATH, 0o666)
  if (hand.open(PATH) !== OWN) throw new Error("not the first descriptor")
  const child = prepare?.(hand)
  let theirs: Uint8Array | undefined
  const meanwhile = (other: Hand): void => void (theirs = act(other, child))
  return atEachStep(name, hand, OWN, meanwhile, (step) => {
    const count = read(hand, OWN, wanted)
    if (count !== 0) bad.push(`${name}, at step ${step}: errno ${count}`)
    else if (!right(bytesOf(hand), theirs))
      bad.push(
        `${name}, at step ${step}: ${bytesOf(hand).length} bytes that were never there together`,
      )
    theirs = undefined
  })
}

/** A long read that has come to the end is over, also when somebody has appended to the file since. The next one gets that. */
function readWhileAppended(bad: string[]): string {
  const name = "a long read while somebody appends"
  const h = new Hand(false)
  const whole = text(Kind.Old, WANTED + SHORT)
  fill(h, PATH, whole.subarray(0, WANTED))
  h.chmod(PATH, 0o666)
  const theirs = h.as(SPARE).open(PATH, { write: true, appends: true })
  if (h.as(OWN).open(PATH) !== OWN) throw new Error("not the first descriptor")
  const act = (other: Hand): void => {
    const { task, world } = other
    if (world.by.write(task, theirs, whole.subarray(WANTED)) !== SHORT) throw new Error("no room")
    hasSize(other, PATH, whole.length)
  }
  return atEachStep(name, h, OWN, act, (step, position) => {
    const errno = read(h, OWN, LONG)
    const got = bytesOf(h)
    const at = position(OWN)
    if (errno !== 0 || at !== got.length || !has(got, whole.subarray(0, at)))
      bad.push(`${name}, at step ${step}: errno ${errno}, ${got.length} bytes, and it is at ${at}`)
  })
}

/** They get all of a write over several pages, or nothing. While the file is changing they would wait. */
function readWhileWritten(bad: string[]): string {
  const h = new Hand(false)
  const {
    kernel: { memory },
    at,
    tasks,
  } = h.world
  fill(h, PATH, text(Kind.Old))
  h.chmod(PATH, 0o666)
  const reader = new Hand(false).with(newWorker(memory, at, OTHER, tasks)).as(SPARE)
  const { files, kernel } = reader.world
  const theirs = reader.open(PATH)
  const handle = kernel.fileWord(kernel.file(reader.task.slot, theirs), F.Target)
  const position = files.at.handle + handle * HandleField.WORDS + HandleField.POSITION
  const look = (): string => {
    files.w.fill(0, position, position + 2)
    const count = read(reader, theirs, STEP)
    return count === 0 ? bytesOf(reader).join() : `errno ${count}`
  }
  const sequence = files.at.inode + h.world.rowOf(PATH) * InodeField.WORDS + InodeField.SEQ
  const seen: string[] = []
  const file = h.open(PATH, { write: true })
  h.world.by.seek(h.task, file, SHORT, Whence.SET)
  const old = look()
  const world = newWorker(memory, at, WORKER, tasks, () => {
    if ((files.w[sequence]! & 1) === 0) seen.push(look())
  })
  const count = write(new Hand(false).with(world).as(OWN), file, STEP)
  const now = look()
  if (count !== 0 || now === old) bad.push(`write: errno ${count}`)
  const torn = seen.filter((each) => each !== old && each !== now).length
  if (torn > 0) bad.push(`${torn} of ${seen.length} looks during a write saw a part of it`)
  if (!seen.includes(old)) bad.push("nobody looked before the write")
  return `read while somebody writes: ${seen.length} times`
}

/** From some step on the number of a socket stands for another one. Each is a socket, so nobody may hear that there is none. */
function talkWhileReplaced(use: "send" | "recv", bad: string[]): string {
  const h = new Hand(false)
  const program = new Program(h, SOCKET_PAGES)
  program.list([BUFFER, SHORT])
  const [own, next] = [pairWithBytes(program), pairWithBytes(program)]
  const replacing = new Replacing(h, secondThread(h), next, own)
  const flags = use === "recv" ? Message.PEEK : 0
  const name = `${use} while another thread puts a socket there`
  return atEachStep(name, h, OWN, replacing.act, (step) => {
    const caller = new Program(h, SOCKET_PAGES, emptyMemory(SOCKET_PAGES))
    const errno = caller.net(use, own, BUFFER, SHORT, flags, RESULT)
    if (errno !== 0) bad.push(`${use}, at step ${step}: errno ${errno}`)
    const left = replacing.check()
    if (left) bad.push(`${use}, at step ${step}: ${left}`)
  })
}
/** One end of a new connection, whose other end has written the list of the program. */
function pairWithBytes(program: Program): number {
  const errno = program.net("socketpair", Domain.UNIX, SocketType.STREAM, 0, RESULT)
  if (errno !== 0) throw new Error(`socketpair: errno ${errno}`)
  const { view } = program
  const [own, peer] = [view.getUint32(RESULT, true), view.getUint32(RESULT + WORD, true)]
  program.write(peer)
  return own
}

const DATAGRAMS = "a datagram socket"
/** What a descriptor stands for first. Each makes it, with `SHORT` bytes to read, and answers its number. */
const firsts: Readonly<Record<string, (program: Program, isRead: boolean) => number>> = {
  "a pipe": (program, isRead) => {
    program.pipe()
    const { view } = program
    const [from, to] = [view.getUint32(OUT, true), view.getUint32(OUT + WORD, true)]
    program.write(to)
    return isRead ? from : to
  },
  [DATAGRAMS]: (program) => {
    const address = inet(5000)
    const errno = program.net("socket", Domain.INET4, SocketType.DGRAM, 0, RESULT)
    if (errno !== 0) throw new Error(`socket: errno ${errno}`)
    const fd = program.view.getUint32(RESULT, true)
    for (const name of ["bind", "connect"] as const)
      if (netWith(program.h, name, fd, address) !== 0) throw new Error(name)
    if (program.write(fd) !== 0) throw new Error("no datagram")
    return fd
  },
  "a connection": pairWithBytes,
  "a terminal": (program, isRead) => {
    const [master, slave] = program.terminal(PtyFlag.NOCTTY)
    program.write(slave)
    return isRead ? master : slave
  },
  "a device": (program) => {
    program.h.world.root.device("/dev/zero", Device.ZERO)
    return program.h.open("/dev/zero", { write: true })
  },
}
/** What the program does with the number, and what of it is wrong. */
type Use = (program: Program, fd: number, theirs: number) => string | undefined
const uses: Readonly<Record<string, Use>> = {
  read: (program, fd) => {
    const errno = program.read(fd)
    if (errno !== 0) return `errno ${errno}`
    const got = program.bytes.slice(BUFFER, BUFFER + program.moved!)
    const isWhole = got.length === SHORT && got.every((byte) => byte === got[0])
    return isWhole ? undefined : `bytes ${got.join()}`
  },
  write: (program, fd) => {
    const errno = program.write(fd)
    return errno === 0 && program.moved === SHORT ? undefined : `errno ${errno}`
  },
  recv: (program, fd) => {
    const errno = program.net("recv", fd, BUFFER, SHORT, Message.PEEK, RESULT)
    return errno === 0 || errno === ENOTSOCK ? undefined : `errno ${errno}`
  },
  send: (program, fd, theirs) => {
    const errno = program.net("send", fd, BUFFER, SHORT, 0, RESULT)
    if (errno !== 0 && errno !== ENOTSOCK) return `errno ${errno}`
    readAt(program.h, theirs, 0, SHORT)
    const isTheirs = bytesOf(program.h).every((byte) => byte === Kind.New)
    return isTheirs ? undefined : "the file has what was sent"
  },
}
/** One whose bytes are in the image, and that is only open for reading. */
const PROGRAM = "a program of the image"
const NEWS = new Uint8Array(SHORT).fill(Kind.New)
function openProgram({ h }: Program): number {
  new Image([NEWS]).install(h.world, PATH, 0)
  return h.open(PATH)
}
/** What a descriptor stands for afterwards, with `SHORT` other bytes to read. */
const seconds = {
  "a file": ({ h }) => {
    fill(h, PATH, NEWS)
    h.chmod(PATH, 0o666)
    return h.open(PATH, { write: true })
  },
  [PROGRAM]: openProgram,
  // It has no position, and nothing of the store behind it.
  "a pipe": (program) => {
    program.fill(Kind.New)
    return firsts["a pipe"]!(program, true)
  },
} as const satisfies Readonly<Record<string, (program: Program) => number>>
/** From some step on the number stands for something else. The call is for one of the two, and Rust answers both. */
function useWhileReplaced(
  use: string,
  first: string,
  bad: string[],
  second: keyof typeof seconds = "a file",
): string {
  const h = new Hand(false)
  const image = new Image([NEWS])
  image.giveTo(h.world)
  const newProgram = (): Program => {
    const program = new Program(h, SOCKET_PAGES, emptyMemory(SOCKET_PAGES))
    program.fill(Kind.Old)
    program.list([BUFFER, SHORT])
    return program
  }
  const theirs = seconds[second](newProgram())
  const opens = first === PROGRAM ? openProgram : firsts[first]!
  const own = opens(newProgram(), use !== "write")
  const replacing = new Replacing(h, secondThread(h), theirs, own)
  const name = `${use} of ${first} while another thread puts ${second} there`
  const isMissed = (): boolean => {
    const { core } = h.world.kernel
    if (!(core instanceof CheckedCore)) throw new Error("this needs the build with pauses")
    return core.tally.calls[use in SOCKET_IMPORTS ? use : `fd_${use}`]!.missed !== 0
  }
  return atEachStep(name, h, OWN, replacing.act, (step) => {
    image.giveTo(h.world)
    const wrong = uses[use]!(newProgram(), own, theirs)
    if (wrong !== undefined) bad.push(`${name}, at step ${step}: ${wrong}`)
    if (isMissed()) bad.push(`${name}, at step ${step}: it goes on to TypeScript`)
    if (h.world.kernel.proc(h.task.slot, P.Uses) !== 0)
      bad.push(`${name}, at step ${step}: it keeps a file`)
    const left = replacing.check()
    if (left) bad.push(`${name}, at step ${step}: ${left}`)
  })
}

/** The last use of a deleted file is at `OWN`, and another file at `NEXT`. */
const NEXT = 1
interface Race {
  /** What the other thread closes. */
  readonly closes: number
  call(h: Hand): number | undefined
  /** `before` are the open files at the first two numbers before anybody closed one. */
  isRight(
    answer: number | undefined,
    theirs: Closing,
    h: Hand,
    before: readonly [own: number, next: number],
  ): boolean
}
/** What the other thread has heard, if it came at all. `isLate` when the first two numbers had the same file by then. */
interface Closing {
  readonly answer?: number
  readonly isLate: boolean
}
const isAtBoth = ({ task, world: { kernel } }: Hand): boolean =>
  kernel.file(task.home, OWN) >= 0 && kernel.file(task.home, OWN) === kernel.file(task.home, NEXT)
const isClosed = ({ task, world: { kernel } }: Hand): boolean =>
  kernel.file(task.home, OWN) === NONE
/** Each number is closed once, and nothing of the file stays. */
const RACES: Readonly<Record<string, Race>> = {
  "close while another thread closes the file": {
    closes: OWN,
    call: (h) => close(h, OWN),
    isRight: (errno, { answer }) => [errno, answer].filter((said) => said === 0).length === 1,
  },
  "dup2 onto a file that another thread closes": {
    closes: OWN,
    call: (h) => dupTo(h, NEXT, OWN, DupFlag.EXACT),
    // Who comes after it closes the new one.
    isRight: (errno, { answer, isLate }, h) =>
      errno === 0 && (isLate ? answer === 0 && isClosed(h) : isAtBoth(h)),
  },
  // TypeScript would find out too, so this asks the module, which has to know it by itself.
  "dup2 of a file that another thread closes": {
    closes: NEXT,
    call: ({ task, world: { kernel } }) => kernel.core?.dup(task.slot, NEXT, OWN, true, false),
    // Whoever finds the second number closed changes nothing. Otherwise the first one has its file, also when that is closed later.
    isRight: (fd, { answer, isLate }, { task, world: { kernel } }, [own, next]) => {
      const isClosedFirst = answer !== undefined && !isLate
      const [said, there] = isClosedFirst ? [-Errno.BADF, own] : [OWN, next]
      const left = answer === undefined ? next : NONE
      return (
        fd === said &&
        kernel.file(task.home, OWN) === there &&
        kernel.file(task.home, NEXT) === left &&
        (answer ?? 0) === 0
      )
    },
  },
}
function closeTogether(bad: string[]): string[] {
  return Object.entries(RACES).map(([name, { closes, call, isRight }]) => {
    const h = new Hand(false)
    hasDeleted(h)
    if (h.open("/etc") !== NEXT) throw new Error("not the second descriptor")
    const helper = secondThread(h)
    const { kernel } = h.world
    const before = [kernel.file(h.task.home, OWN), kernel.file(h.task.home, NEXT)] as const
    let theirs: Closing = { isLate: false }
    const act = ({ world }: Hand): void => {
      const isLate = isAtBoth(h)
      theirs = { answer: world.processes.tryClose(helper.home, closes), isLate }
    }
    return atEachStep(name, h, OWN, act, (step) => {
      const answer = call(h)
      if (!isRight(answer, theirs, h, before))
        bad.push(`${name}, at step ${step}: ${answer} and ${theirs.answer}`)
      if (h.world.store[Head.DYING] !== 0) bad.push(`${name}, at step ${step}: the file stays`)
      theirs = { isLate: false }
    })
  })
}

/** Whether no value comes much more often than the others in the bytes of any step. Zeros and the text of a file have such ones. */
function isRandom(got: Uint8Array): boolean {
  for (let from = 0; from < got.length; from += STEP) {
    const times = new Uint32Array(BYTES)
    for (const byte of got.subarray(from, from + STEP)) times[byte]!++
    if (times.some((count) => count > MOST_OF_ONE)) return false
  }
  return true
}
const LONG_TEXT = text(Kind.New, LONG)
const LONG_PROGRAM = programOf(LONG, 0)
/** What a long read may be of, and whether it has all of that and nothing else. The one without a device is a file. */
interface Source {
  readonly device?: Device
  readonly isOfImage?: boolean
  isAll(got: Uint8Array, wanted: number): boolean
}
const sources = {
  "a file": { isAll: (got, wanted) => has(got, LONG_TEXT.subarray(0, wanted)) },
  [PROGRAM]: {
    isOfImage: true,
    isAll: (got, wanted) => has(got, LONG_PROGRAM.subarray(0, wanted)),
  },
  nothing: { device: Device.NULL, isAll: (got) => got.length === 0 },
  zeros: {
    device: Device.ZERO,
    isAll: (got, wanted) => got.length === wanted && got.every((byte) => byte === 0),
  },
  "random bytes": {
    device: Device.URANDOM,
    isAll: (got, wanted) => got.length === wanted && isRandom(got),
  },
} as const satisfies Readonly<Record<string, Source>>
type SourceName = keyof typeof sources
enum After {
  /** The other thread ends right after that. */
  Ends = "and ends",
  /** The place of the first one in the tables goes to a device that somebody else opens. */
  Reused = "and somebody opens a third one",
}
/** What another thread puts in the place of the first one, and what happens right after that. */
interface Swap {
  readonly cold?: boolean
  readonly first: SourceName
  readonly second: SourceName
  readonly after?: After
  readonly wanted?: number
}
const swaps: readonly Swap[] = [
  { first: "a file", second: "zeros", cold: true },
  { first: "a file", second: PROGRAM, cold: true },
  { first: "zeros", second: "a file" },
  { first: "random bytes", second: "a file" },
  { first: "zeros", second: "nothing" },
  { first: "zeros", second: "random bytes" },
  { first: "random bytes", second: "zeros" },
  { first: "zeros", second: "a file", after: After.Ends },
  { first: "random bytes", second: "nothing", after: After.Ends },
  { first: "zeros", second: "a file", after: After.Reused },
  { first: "zeros", second: "a file", after: After.Reused, wanted: SHORT },
  { first: PROGRAM, second: "a file" },
  { first: PROGRAM, second: "a file", wanted: SHORT },
  { first: PROGRAM, second: "a file", after: After.Ends },
  { first: PROGRAM, second: "a file", after: After.Reused },
  { first: PROGRAM, second: "zeros" },
  { first: "a file", second: PROGRAM },
  { first: "a file", second: PROGRAM, after: After.Ends },
  { first: "a file", second: "zeros", after: After.Ends },
  { first: "zeros", second: PROGRAM },
]
const reads = {
  read: (program: Program, fd: number) => program.read(fd),
  pread: (program: Program, fd: number) => program.readAt(fd, 0),
} as const
/** From some step on the number of a device or a file stands for something else. The read is all of one of the two. */
function readWhileReplaced(
  how: keyof typeof reads,
  { first, second, after, cold, wanted = LONG }: Swap,
  bad: string[],
): string {
  const what = `${how} ${wanted} bytes of ${first} while another thread puts ${second} there`
  const name = after ? `${what} ${after}` : what
  const h = new Hand(cold ?? false)
  fill(h, PATH, LONG_TEXT)
  h.chmod(PATH, 0o666)
  const image = new Image([LONG_PROGRAM])
  image.giveTo(h.world)
  const opens = (path: string, { device, isOfImage }: Source): number => {
    if (isOfImage) {
      image.install(h.world, path, 0)
      return h.open(path)
    }
    if (device === undefined) return h.open(PATH)
    h.world.root.device(path, device)
    return h.open(path)
  }
  const own = opens("/open/first", sources[first])
  const theirs = opens("/open/second", sources[second])
  h.world.root.device(THIRD, Device.URANDOM)
  const page = cold ? new ColdFile(h, PATH, 1) : undefined
  const helper = secondThread(h)
  let reused = 0
  let row: number = NONE
  const act = (other: Hand): void => {
    const before = putAt(other, helper, theirs, own)
    if (after === After.Ends) other.world.processes.end(helper.slot, THREAD_OVER)
    if (after !== After.Reused) {
      row = before
      return
    }
    const third = other.open(THIRD)
    if (third < 0) throw new Error("nobody opens it")
    if (other.world.kernel.file(other.task.slot, third) === before) reused++
  }
  const label = cold ? `${name} with a cold page` : name
  const said = atEachStep(label, h, OWN, act, (step, position) => {
    const wrong = (what: string): void => void bad.push(`${name}, at step ${step}: ${what}`)
    image.giveTo(h.world)
    const program = new Program(h, SOCKET_PAGES, emptyMemory(SOCKET_PAGES))
    if (page)
      program.onPark = () => {
        if (!page.isAsked) throw new Error("the wrong page")
        page.answer()
      }
    program.list([BUFFER, wanted])
    const errno = reads[how](program, own)
    const got = program.bytes.slice(BUFFER, BUFFER + (program.moved ?? 0))
    const isOfSecond = sources[second].isAll(got, wanted)
    if (errno !== 0 || !(isOfSecond || sources[first].isAll(got, wanted)))
      wrong(`errno ${errno}, ${got.length} bytes that are not all of one`)
    if (tallies.at(-1)?.calls[`fd_${how}`]?.missed !== 0) wrong("it goes on to TypeScript")
    if (h.world.kernel.proc(h.task.slot, P.Uses) !== 0) wrong("it keeps a file")
    if (row !== NONE && h.world.kernel.fileWord(row, F.Kind) !== FileKind.Free)
      wrong("the first one stays open")
    row = NONE
    if ("device" in sources[second]) return
    const at = position(theirs)
    if (at !== (isOfSecond && how === "read" ? wanted : 0)) wrong(`the second one is at ${at}`)
  })
  if (after === After.Reused && reused === 0) bad.push(`${name}: nobody got the row`)
  return said
}

/** A close and the reuse of its row can straddle the check for a missing handle. */
function coldWhileReused(how: keyof typeof reads, bad: string[]): string {
  const h = new Hand(true)
  const second = "/open/second"
  const replacement = text(Kind.Foreign, LONG)
  fill(h, PATH, LONG_TEXT)
  fill(h, second, replacement)
  fill(h, THIRD, text(Kind.Old, LONG))
  h.chmod(THIRD, 0o666)
  const own = h.open(PATH)
  const theirs = h.open(second)
  const original = h.world.kernel.file(h.task.slot, own)
  const page = new ColdFile(h, PATH, 1)
  const helper = secondThread(h)
  let reused = 0
  const replace = (other: Hand): void => {
    putAt(other, helper, theirs, own)
  }
  const reuse = (other: Hand): void => {
    const fd = other.open(THIRD)
    if (fd < 0) throw new Error("third open")
    if (other.world.kernel.file(other.task.slot, fd) === original) reused++
  }
  const name = `${how} a cold file while its row is reused`
  const check = (step: number, position: (fd: number) => number): void => {
    const program = new Program(h, PROGRAM_PAGES, emptyMemory(PROGRAM_PAGES))
    program.onPark = () => page.answer()
    program.list([BUFFER, LONG])
    const errno = reads[how](program, own)
    const got = program.bytes.subarray(BUFFER, BUFFER + (program.moved ?? 0))
    const replaced = has(got, replacement)
    if (errno !== 0 || !(replaced || has(got, LONG_TEXT)))
      bad.push(`${name}, step ${step}: errno ${errno}, ${got.length} bytes`)
    if (position(theirs) !== (replaced && how === "read" ? LONG : 0))
      bad.push(`${name}, step ${step}: wrong position`)
    if (tallies.at(-1)?.calls[`fd_${how}`]?.missed !== 0)
      bad.push(`${name}, step ${step}: went to TypeScript`)
  }
  const result = atEachStep(name, h, OWN, replace, check, reuse)
  if (!reused) bad.push(`${name}: no reuse`)
  return result
}

/** A replacement can still be a regular file without giving the reader access to its bytes. */
function preadWhileRestricted(pathOnly: boolean, wanted: number, bad: string[]): string {
  const kind = pathOnly ? "a name" : "a write-only file"
  const name = `pread of ${wanted} bytes while another thread puts ${kind} there`
  const h = new Hand(false)
  const original = text(Kind.Old, wanted)
  fill(h, PATH, original)
  fill(h, THIRD, text(Kind.Foreign, wanted))
  const own = h.open(PATH)
  const theirs = pathOnly ? h.open(THIRD, { flags: Open.PATH }) : openAs(h, THIRD, Rights.WRITE)
  if (own < 0 || theirs < 0) throw new Error(`${name}: open failed`)
  const replacing = new Replacing(h, secondThread(h), theirs, own)
  return atEachStep(name, h, OWN, replacing.act, (step) => {
    const errno = readAt(h, own, 0, wanted)
    const left = replacing.check()
    if (left) bad.push(`${name}, at step ${step}: ${left}`)
    if (errno === Errno.BADF) return
    if (errno !== 0 || !has(bytesOf(h), original))
      bad.push(`${name}, at step ${step}: expected the original bytes or EBADF, got errno ${errno}`)
  })
}

/** From some step on the number of an `eventfd` stands for a file. Both numbers of a write go to the same one of the two. */
function addWhileReplaced(bad: string[]): string {
  const name = "write two numbers while another thread puts a file there"
  const NUMBER_BYTES = 8
  const h = new Hand(false)
  const first = new EventProgram(h)
  if (first.eventfd(0, Flag.NONBLOCK) !== OWN || first.dup(OWN, NEXT) !== NEXT)
    throw new Error("there is no counter")
  const file = h.open(PATH, { flags: Open.CREAT | Open.TRUNC, write: true })
  const helper = secondThread(h)
  const act = (other: Hand): void => {
    putAt(other, helper, file, OWN)
  }
  return atEachStep(name, h, OWN, act, (step, position) => {
    const program = new EventProgram(h, PROGRAM_PAGES, emptyMemory(PROGRAM_PAGES))
    program.view.setBigUint64(BUFFER, 1n, true)
    program.view.setBigUint64(BUFFER + NUMBER_BYTES, 2n, true)
    program.list([BUFFER, NUMBER_BYTES], [BUFFER + NUMBER_BYTES, NUMBER_BYTES])
    const answer = `${program.write(OWN)}, ${program.moved} bytes`
    if (tallies.at(-1)?.calls.fd_write?.missed !== 0)
      bad.push(`${name}, at step ${step}: it goes on to TypeScript`)
    const inFile = position(file)
    const got = `${answer}, ${inFile} in the file, counted ${program.take(NEXT)}`
    const isRight =
      got === "0, 16 bytes, 0 in the file, counted 3" ||
      got === `0, 16 bytes, 16 in the file, counted ${Errno.AGAIN}`
    if (!isRight) bad.push(`${name}, at step ${step}: ${got}`)
  })
}

/** How many blocks of 512 bytes a file of so many bytes takes that has no holes. */
const blocksIn = (bytes: number): number => Math.ceil(bytes / 4096) * 8
/** All that is told of a file was true at one moment, but for its blocks. Those are counted last, so they may be from between. */
function lookWhileChanged(bad: string[]): string {
  const h = new Hand(false)
  fill(h, PATH, text(Kind.Old))
  h.chmod(PATH, 0o666)
  // The cut changes the size and the time.
  setTimes(h, PATH)
  h.open(PATH)
  let blocks = 0
  const look = (): string => {
    const errno = fstat(h, OWN)
    blocks = blocksOf(h)
    return errno === 0 ? besideBlocks(h) : `errno ${errno}`
  }
  const old = look()
  const change = (other: Hand): void => {
    if (truncate(other, PATH, SHORT) !== 0) throw new Error("it stays as long")
    hasSize(other, PATH, SHORT)
  }
  const live = tablesOf(h.world)
  const before = copyOf(live)
  change(h)
  const changed = look()
  restore(live, before)
  return atEachStep("fstat while somebody cuts the file", h, OWN, change, (step) => {
    const told = look()
    if (told !== old && told !== changed) bad.push(`fstat at step ${step} tells of two moments`)
    if (blocks < blocksIn(SHORT) || blocks > blocksIn(LENGTH))
      bad.push(`fstat at step ${step} tells of ${blocks} blocks`)
  })
}
/** Another thread closes a deleted file meanwhile, and its row goes to one that is as long and has only holes. */
function lookWhileClosed(bad: string[]): string {
  const HOLLOW = "/open/hollow"
  const h = new Hand(false)
  fill(h, PATH, text(Kind.Old))
  h.open(PATH)
  unlink(h, PATH)
  const helper = secondThread(h)
  const act = (other: Hand): void => {
    other.world.processes.close(helper.home, OWN)
    fill(other, HOLLOW, new Uint8Array())
    if (truncate(other, HOLLOW, LENGTH) !== 0) throw new Error("it stays empty")
    hasSize(other, HOLLOW, LENGTH)
  }
  return atEachStep("fstat while another thread closes the file", h, OWN, act, (step) => {
    const errno = fstat(h, OWN)
    const blocks = blocksOf(h)
    if (errno === 0 ? blocks !== blocksIn(LENGTH) : errno !== Errno.BADF)
      bad.push(`fstat at step ${step} of a file that is closed: errno ${errno}, ${blocks} blocks`)
  })
}
const programs = new Image([LONG_PROGRAM])
const putProgram = (other: Hand): void => programs.install(other.world, PATH, 0)
/** What takes the name of a long file while a call cuts it. Nothing of it has a size, and nobody waits for it. */
const inItsPlace: Readonly<Record<string, (other: Hand) => void>> = {
  "a FIFO": (other) => makeFifo(other.world, PATH),
  "a pipe": (other) => void symlink(other, `/proc/self/fd/${OWN}`, PATH),
  "a file of /proc": (other) => void symlink(other, "/proc/self/comm", PATH),
  "a terminal": (other) => other.world.root.device(PATH, Device.TTY),
}
function cutWhileReplaced(
  name: string,
  put: (other: Hand) => void,
  bad: string[],
  size = 0,
): string {
  const h = new Hand(false)
  h.addProc()
  if (new EventProgram(h).pipe() !== 0) bad.push("there is no pipe")
  const file = h.open(PATH, { flags: Open.CREAT, write: true })
  if (fillAt(h, file, STEP_PAGES * PAGE, 1) !== 0) bad.push("the file is not long")
  // The Worker of the call stops at each step. A look from there could let the file be replaced after the call.
  const unstopped = new Hand(false).with(h.world)
  const { ino } = unstopped.look(PATH)
  let isReplaced = false
  const act = (other: Hand): void => {
    if (unlink(other, PATH) !== 0) throw new Error("it keeps its name")
    put(other)
    if (other.stat(PATH, { nofollow: true }) !== 0) throw new Error("nothing takes the name")
    if (other.look(PATH, { nofollow: true }).ino === ino) throw new Error("the file is still there")
    isReplaced = true
  }
  const what = `cut a file to ${size} bytes while ${name} takes its name`
  return atEachStep(what, h, OWN, act, (step) => {
    programs.giveTo(h.world)
    isReplaced = false
    const errno = truncate(h, PATH, size)
    if (!isReplaced && (errno !== 0 || unstopped.look(PATH).size !== size))
      bad.push(`${what}, at step ${step}: errno ${errno} with the file still there`)
    if (errno !== 0 && errno !== Errno.INVAL) bad.push(`${what}, at step ${step}: ${errno}`)
    if (tallies.at(-1)?.calls.path_truncate?.missed !== 0)
      bad.push(`${what}, at step ${step}: it goes on to TypeScript`)
  })
}
/** Whoever opens a path gets one of the two files, and empties no other one. */
function openWhileReplaced(flags: number, bad: string[]): string {
  const h = new Hand(false)
  for (const [path, kind] of [
    [PATH, Kind.Old],
    [THIRD, Kind.New],
  ] as const) {
    fill(h, path, text(kind, SHORT))
    h.chmod(path, 0o666)
  }
  // The Worker of the call stops at each step, so the looks are from another one.
  const unstopped = new Hand(false).with(h.world)
  const [first, second] = [PATH, THIRD].map((path) => unstopped.look(path).ino)
  const act = (other: Hand): void => {
    if (rename(other, THIRD, PATH) !== 0) throw new Error("it keeps its name")
  }
  const name = `open a path with flags ${flags} while another file takes its name`
  return atEachStep(name, h, OWN, act, (step) => {
    const program = new Program(h)
    const errno = program.open(PATH, Rights.BOTH, 0, flags)
    if (errno !== 0) return void bad.push(`${name}, at step ${step}: errno ${errno}`)
    const { ino, size } = unstopped.look(PATH)
    if (ino !== first && ino !== second) bad.push(`${name}, at step ${step}: a third file`)
    if (fstat(h, program.opened!) !== 0) bad.push(`${name}, at step ${step}: it isn't open`)
    // The second one is still whole when the first one was opened and then lost its name.
    const isWhole = size === SHORT || (size === 0 && flags === Open.TRUNC)
    if (!isWhole) bad.push(`${name}, at step ${step}: ${size} bytes`)
  })
}
/** Either file can answer. */
function switchKind(use: string, bad: string[]): string {
  const h = new Hand(false)
  const { open, call, name } = changes[use]!
  const setup = new Program(h, SOCKET_PAGES)
  setup.list([BUFFER, SHORT])
  const [own, next] = open(setup)
  if (own < 0 || next < 0) throw new Error(`${use}: could not open ${own}, ${next}`)
  const replacing = new Replacing(h, secondThread(h), next, own)
  return atEachStep(use, h, OWN, replacing.act, (step) => {
    const program = new Program(h, SOCKET_PAGES, emptyMemory(SOCKET_PAGES))
    program.list([BUFFER, SHORT])
    const errno = call(program, own)
    if (errno !== 0) bad.push(`${use}, at step ${step}: errno ${errno}`)
    if (tallies.at(-1)?.calls[name]?.missed !== 0)
      bad.push(`${use}, at step ${step}: it goes on to TypeScript`)
    if (h.world.kernel.proc(h.task.slot, P.Uses) !== 0)
      bad.push(`${use}, at step ${step}: it keeps a file`)
    const left = replacing.check()
    if (left) bad.push(`${use}, at step ${step}: ${left}`)
  })
}
const fileToDevice = (program: Program): readonly [number, number] => [
  seconds["a file"](program),
  firsts["a device"]!(program, false),
]
function procToFile(program: Program): readonly [number, number] {
  program.h.addProc()
  return [program.h.open("/proc/sys/kernel/osrelease"), seconds["a file"](program)]
}
const streamToDatagrams = (program: Program): readonly [number, number] => [
  pairWithBytes(program),
  firsts[DATAGRAMS]!(program, true),
]
const datagramsToStream = (program: Program): readonly [number, number] => [
  firsts[DATAGRAMS]!(program, true),
  pairWithBytes(program),
]
type Change = {
  readonly name: string
  open(program: Program): readonly [number, number]
  call(program: Program, fd: number): number | undefined
}
const send = (p: Program, fd: number): number | undefined =>
  p.net("send", fd, BUFFER, SHORT, 0, RESULT)
const recv = (p: Program, fd: number): number | undefined =>
  p.net("recv", fd, BUFFER, SHORT, 0, RESULT)
const changes: Readonly<Record<string, Change>> = {
  "write from file to device": {
    name: "fd_write",
    open: fileToDevice,
    call: (p, fd) => p.write(fd),
  },
  "pwrite from file to device": {
    name: "fd_pwrite",
    open: fileToDevice,
    call: (p, fd) => p.writeAt(fd, 0),
  },
  "read from proc to file": { name: "fd_read", open: procToFile, call: reads.read },
  "pread from proc to file": { name: "fd_pread", open: procToFile, call: reads.pread },
  "read from stream to datagrams": { name: "fd_read", open: streamToDatagrams, call: reads.read },
  "write from stream to datagrams": {
    name: "fd_write",
    open: streamToDatagrams,
    call: (p, fd) => p.write(fd),
  },
  "send from stream to datagrams": { name: "send", open: streamToDatagrams, call: send },
  "recv from stream to datagrams": { name: "recv", open: streamToDatagrams, call: recv },
  "send from datagrams to stream": { name: "send", open: datagramsToStream, call: send },
  "recv from datagrams to stream": { name: "recv", open: datagramsToStream, call: recv },
}

/** Both ends accept an empty write even when the descriptor changes sides during the call. */
function emptyWhileReplaced(bad: string[]): string {
  const h = new Hand(false)
  const [master, slave] = new Program(h).terminal(PtyFlag.NOCTTY)
  const replacing = new Replacing(h, secondThread(h), master, slave)
  const name = "empty write while another thread puts the master there"
  return atEachStep(name, h, OWN, replacing.act, (step) => {
    const program = new Program(h, PROGRAM_PAGES, emptyMemory(PROGRAM_PAGES))
    program.list([BUFFER, 0])
    const errno = program.write(slave)
    if (errno !== 0 || program.moved !== 0)
      bad.push(`${name}, at step ${step}: errno ${errno}, moved ${program.moved}`)
    const left = replacing.check()
    if (left) bad.push(`${name}, at step ${step}: ${left}`)
  })
}
/** Two processes move one position, and no move is lost. */
function seekTogether(bad: string[]): string {
  const [MINE, THEIR] = [5, 7] as const
  const h = new Hand(false)
  fill(h, PATH, text(Kind.Old))
  h.open(PATH)
  const slot = h.world.processes.fork(h.task.slot)
  const child = makeTask(slot, h.world.kernel.proc(slot, P.Pid))
  let moves = 0
  const move = (other: Hand): void => {
    moves += THEIR
    other.world.by.seek(child, OWN, THEIR, Whence.CUR)
  }
  return atEachStep("seek while another process does", h, OWN, move, (step, position) => {
    const errno = seek(h, OWN, MINE, Whence.CUR)
    const at = position(OWN)
    if (errno !== 0 || at !== MINE + moves)
      bad.push(`seek at step ${step}: ${errno}, and it is at ${at}`)
    moves = 0
  })
}

export function between(): PartResult {
  const bad: string[] = []
  const said = Object.entries(acts).map(([name, act]) => tryAct(name, act, bad))
  said.push(...fileLookups(atEachStep, bad))
  said.push(...coldWrites(atEachStep, bad))
  said.push(...movedDatagrams(atEachStep, bad))
  said.push(coldWhileReused("read", bad), coldWhileReused("pread", bad))
  said.push(readWhileAppended(bad), readWhileWritten(bad))
  said.push(talkWhileReplaced("send", bad), talkWhileReplaced("recv", bad))
  for (const swap of swaps)
    said.push(readWhileReplaced("read", swap, bad), readWhileReplaced("pread", swap, bad))
  for (const wanted of [SHORT, LONG])
    said.push(preadWhileRestricted(false, wanted, bad), preadWhileRestricted(true, wanted, bad))
  said.push(addWhileReplaced(bad), lookWhileChanged(bad), lookWhileClosed(bad))
  for (const use of Object.keys(changes)) said.push(switchKind(use, bad))
  for (const flags of [0, Open.TRUNC]) said.push(openWhileReplaced(flags, bad))
  said.push(emptyWhileReplaced(bad), seekTogether(bad), ...closeTogether(bad))
  for (const first of Object.keys(firsts))
    said.push(useWhileReplaced("read", first, bad), useWhileReplaced("write", first, bad))
  for (const use of ["recv", "send"]) said.push(useWhileReplaced(use, "a connection", bad))
  for (const first of Object.keys(firsts)) said.push(useWhileReplaced("read", first, bad, PROGRAM))
  said.push(useWhileReplaced("recv", "a connection", bad, PROGRAM))
  said.push(useWhileReplaced("read", PROGRAM, bad, "a pipe"))
  for (const [name, put] of Object.entries(inItsPlace)) said.push(cutWhileReplaced(name, put, bad))
  // To make it shorter somebody has to bring its contents first.
  for (const size of [0, SHORT]) said.push(cutWhileReplaced(PROGRAM, putProgram, bad, size))
  return { text: said.join("\n"), bad }
}
