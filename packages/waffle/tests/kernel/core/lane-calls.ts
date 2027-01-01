/**
 * What the core in Rust does for programs behind lanes, see `kernel/core/lane-core.ts`: they have a window each and share one room
 * in the kernel's memory. So what a call says has to be its own, before a wait and after it, whatever others do meanwhile. There
 * are no programs here. Each case plays them, and the Worker that lets them go on.
 *
 * `LAB_CORE=rust bun packages/waffle/tests/kernel/core/lane-calls.ts [CASE...]`
 */
import { endLeft, NO_RESTART } from "../../../kernel/abi/placement.ts"
import { LEAVE } from "../../../kernel/abi/trap.ts"
import {
  Clock,
  EAGAIN,
  EINTR,
  ENOSYS,
  EPIPE,
  FdFlag,
  Open,
  RIGHT_READ,
  RIGHT_WRITE,
  SignalMode,
  WaitId,
  WaitOption,
  Whence,
} from "../../../kernel/abi/wire.ts"
import { FOLLOW, STAT_BYTES } from "../../../kernel/abi/file-calls.ts"
import {
  DentryField,
  HandleField,
  LOAD_ROOM,
  Head,
  Absent,
  InodeField,
} from "../../../kernel/tables/store.ts"
import { Ctl } from "../../../kernel/tables/events.ts"
import { LockMode } from "../../../kernel/tables/file-locks.ts"
import { Ioctl, PtyFlag } from "../../../kernel/tables/termios.ts"
import { RINGS } from "../../../kernel/tables/terminal.ts"
import { AREA } from "../../../kernel/core/area.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import { BrokenWord } from "../../../kernel/core/shared-numbers.ts"
import { compileForLanes, loadModules, modulesFrom } from "../../../kernel/core/load.ts"
import { CORE_FILE, LANES_FILE } from "../../../kernel/core/source.ts"
import { laneRoomOf } from "../../../kernel/core/tables.ts"
import { WINDOW_BYTES } from "../../../kernel/lane/layout.ts"
import type { Args } from "../../../kernel/lane/room.ts"
import { Kind, SHAPES, type Shape } from "../../../kernel/lane/shapes.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Change } from "../../../kernel/tables/watches.ts"
import { Errno, F, G, I as Pipe, P, PIPE_BASE, Signal } from "../../../kernel/tables/layout.ts"
import { MaskChange, Ready } from "../../../kernel/tables/process.ts"
import { ModuleRows } from "../core.ts"
import type { Question } from "../../../kernel/worker/task/questions.ts"
import { AT_CWD } from "../world.ts"
import { PLACES as BROKEN } from "../../../tooling/kernel-numbers.ts"
import { Command, FIFO, Flock, makeFifo } from "./added.ts"
import { TimedCore } from "./checked.ts"
import { AREAS } from "./builds.ts"
import { coreFile } from "./files.ts"
import { ColdFile } from "./cold-file.ts"
import {
  answerAll,
  askedFor,
  type Case,
  type Cases,
  fileRow,
  type Findings,
  hearOf,
  runCases,
} from "./findings.ts"
import { inTime, putQuestions, toRead } from "./polling.ts"
import { Program } from "./program.ts"
import { makeFarApart, moved, socketPair } from "./programs.ts"
import { secondThread } from "./relatives.ts"
import { chooseCore } from "./version.ts"
import { raw } from "./with-terminals.ts"
import {
  SECRET,
  OWN,
  LIST,
  OUT,
  STAT,
  PATH,
  SECOND,
  MASK,
  TIME,
  INFO,
  EVENT,
  BUFFER,
  PIECE_BYTES,
  PAGE,
  RAN,
  RAN_AND_RESTARTS,
  WASI,
  FS,
  PROC,
  bytesOf,
  NAMES,
  counted,
  Lanes,
  type Behind,
  two,
  areOf,
  busyAt,
  busyEveryOtherTry,
  isSame,
} from "./behind-lanes.ts"

const { Fifo, FIFO_BASE } = ModuleRows
const SECRETS = [SECRET, 0xa7, 0xc6]
/** What the pointers of a call are: all in the window, across its end, and far outside, with the highest bit and without it. */
const PLACES: readonly ((index: number) => number)[] = [
  (index) => PATH * (index + 1),
  () => WINDOW_BYTES - 4,
  () => -16,
  () => -2147483648,
  () => 0x40000000,
]
/** Where it finds how long something may be, when it has only a pointer to that. */
const HOW_LONG = 3000
/** So many bytes a call may read or write, also when it needs more. */
const LENGTHS = [0, 1, 7, 8, 9, 63, 64, 65]
/** What the program has in its window then, and what others have left in the room. */
const [LETTER, LEFT] = [0x61, [0x41, 0xfe]]
const WITH_LENGTH: ReadonlySet<Kind> = new Set([Kind.Input, Kind.Output, Kind.Partial, Kind.Sized])
/** Where a `filestat` has the size. */
const SIZE_AT = 32
const NO_FILE = 77
/** More often than a page that a call needs goes out of memory again before the call sees it. */
const MANY_LOADS = 100
/** `struct statfs`, and `struct sysinfo`. */
const [STATFS_BYTES, SYSINFO_BYTES] = [88, 64]
/** Times this, a byte is a word that has it four times. */
const EACH_BYTE = 0x01010101
const PIPE_BYTES = 65536
/** So much a program can print that nobody has seen yet. */
const SCREEN_BYTES = RINGS.out - RINGS.echo
/** What one step of a read brings. */
const STEP = AREA.STAGE_BYTES
const WASM_PAGE = 65536
const [LONG, SAVED] = ["/open/long", "/open/saved"]
/** A write of so many takes two steps. */
const LONG_PAGES = 20
/** What a question asks for of them each time that the page it is about has left again. */
const FEWER_PAGES = [LONG_PAGES, 5, 1, 0]
/** More often than any call offers a signal to its program before it sleeps. */
const MOST_OFFERS = 100
/** No signal that asks the program to end. */
const USR1 = 10
/** The page brings the names in this directory. */
const BROUGHT = "/open/brought"
/** What `LaneCore` knows how to bring into the room, or that goes over the stage. */
const COPIED: ReadonlySet<Kind> = new Set([
  Kind.I32,
  Kind.I64,
  Kind.Fixed,
  Kind.Input,
  Kind.Output,
  Kind.Partial,
  Kind.Sized,
])
const bit = (signal: Signal): bigint => 1n << BigInt(signal - 1)
const isNumber = (kind: Kind): boolean => kind === Kind.I32 || kind === Kind.I64
/** Arguments for a call: `first` when it begins with a number, places in the window, and `length` where it wants one. */
function argsWith({ parts, wide }: Shape, first: number, length: number): (number | bigint)[] {
  const args: (number | bigint)[] = wide.map((isWide) => (isWide ? 0n : 0))
  if (parts[0]!.kind === Kind.I32) args[0] = first
  const named = parts.filter(({ kind }) => !isNumber(kind))
  for (const [index, { kind, at, bytes, count }] of named.entries()) {
    args[at] = PATH * (index + 1)
    if (kind === Kind.Sized) args[count] = HOW_LONG
    else if (kind !== Kind.Fixed) args[count] = Math.ceil(length / bytes)
  }
  return args
}

/** What a call answers with each length when others have left these bytes in the room, and the mask that its program then has. */
function outcomesOf({ module, name, whole }: (typeof NAMES)[number], left: number): string[] {
  const shape = SHAPES.get(whole)!
  const newSide = (): { lanes: Lanes; file: number; program: Behind } => {
    const lanes = new Lanes()
    return { lanes, file: lanes.h.open("/open/a", { write: true }), program: lanes.program() }
  }
  let side = newSide()
  const tries = LENGTHS.flatMap((length) => [true, false].map((isFile) => ({ length, isFile })))
  return tries.map(({ length, isFile }) => {
    const { lanes, file, program } = side
    program.bytes.fill(0)
    for (const at of [PATH, 2 * PATH, 3 * PATH]) program.bytes.fill(LETTER, at, at + length)
    program.view.setUint32(HOW_LONG, length, true)
    lanes.room.fill(left)
    const args = argsWith(shape, isFile ? file : AT_CWD, length)
    const answer = program.call(module, name, ...args)
    const isOver = typeof answer === "number"
    const mask = lanes.h.world.kernel.proc(lanes.h.task.slot, P.Blocked).toString(16)
    // Whoever waits makes no other call.
    if (!isOver) side = newSide()
    const what = `${args.join()}: ${isOver ? answer : "it waits"}, mask ${mask}`
    return `${what}, in TypeScript ${lanes.missed.join()}`
  })
}
/** The same two with a terminal. The first one has it, and the second one types and looks. A read waits for so many bytes. */
function atTerminal(least: number): ReturnType<typeof two> & {
  readonly master: number
  readonly slave: number
} {
  const both = two()
  const program = new Program(both.lanes.h)
  const [master, slave] = program.terminal(PtyFlag.NOCTTY)
  program.ioctl(slave, Ioctl.TCSETS, raw(least, 0))
  // The second one began before there was a terminal, so this one takes its place.
  const second = both.lanes.child()
  return { ...both, second, master, slave }
}
/** What a call on a terminal has left in the row of its program. */
const leftOf = (lanes: Lanes, { seat }: Behind): string =>
  [P.TtyCall, P.TtyUntil, P.Uses]
    .map((field) => lanes.h.world.kernel.proc(seat.proc.slot, field))
    .join()
/** `/open/long`, whose read takes several steps. */
function longFile({ h }: Lanes, pages = 5): Uint8Array {
  const all = counted(pages * PAGE)
  h.world.root.put(LONG, all, 0o666)
  return all
}
/** From now on only the disk knows what is in this empty directory. Answers what to do when it has told. */
function forgetNames(h: Hand, path: string): () => void {
  const { store: w, at } = h.world
  const row = at.inode + h.look(path).ino * InodeField.WORDS
  const tell = (names: number): void => {
    w[row + InodeField.ABSENT] = names ? Absent.ALL : Absent.NONE
    w[row + InodeField.COUNT] = names
  }
  tell(1)
  return () => tell(0)
}
/** The file behind `fd` is of no kind. Answers its row. */
function takeKind({ task, world: { files, kernel } }: Hand, fd: number): number {
  const { w, at } = files
  const handle = kernel.fileWord(kernel.file(task.home, fd), F.Target)
  const ino = w[at.handle + handle * HandleField.WORDS + HandleField.INODE]!
  w[at.inode + ino * InodeField.WORDS + InodeField.MODE] = 0
  return ino
}
/** From now on only the disk knows this name. Answers what to do when it has told. */
function forgetName(h: Hand, path: string): () => void {
  const { store: w, at } = h.world
  const file = fileRow(h, path)
  let child = at.dentry + DentryField.CHILD
  while (w[child] !== file) child += DentryField.WORDS
  const directory = fileRow(h, path.slice(0, path.lastIndexOf("/")))
  const absent = at.inode + directory * InodeField.WORDS + InodeField.ABSENT
  const hash = child - DentryField.CHILD + DentryField.HASH
  const kept = w[hash]!
  // Nobody finds the name by its text then, or goes where the path has led before.
  w[hash] = ~kept
  // It is odd only while names move.
  w[Head.MOVED]! += 2
  w[absent] = Absent.ALL
  return () => {
    w[hash] = kept
    w[absent] = Absent.NONE
  }
}
/** A program with a handler for HUP that makes calls itself, while a `read` waits. */
async function readWithHandler(
  f: Findings,
  flags: number,
): Promise<{ result: number; got: string }> {
  const { lanes, first, second, reads, writes, disturb } = two()
  let ran = 0
  const handler = async (): Promise<void> => {
    ran++
    disturb()
    const [from, to] = first.pipe()
    f.equal("a write in the handler", await lanes.through(first.write(to, counted(7), PATH)), 0)
    f.equal("a read in the handler", await lanes.through(first.read(from, 100, SECOND)), 0)
    f.equal("a sleep in the handler", await lanes.through(first.sleep(1)), 0)
    f.isTrue(
      "the handler reads its bytes",
      isSame(first.bytes.slice(SECOND, SECOND + 7), counted(7)),
    )
  }
  first.handle(Signal.HUP, handler, flags)
  const reading = first.read(reads, 50)
  f.isTrue("the read waits", typeof reading !== "number")
  void second.kill(first.pid, Signal.HUP)
  await lanes.settle()
  // The handler sleeps, so this may come before its end or after it.
  await lanes.through(second.write(writes, counted(20)))
  const result = await lanes.through(reading)
  f.equal("how often the handler ran", ran, 1)
  const got = result === 0 ? first.bytes.slice(BUFFER, BUFFER + first.out).join() : ""
  f.equal("calls in TypeScript", lanes.missed.join(), "")
  f.isWhole(lanes.h)
  return { result, got }
}

const cases: Cases = {
  async "a system loads this only when it needs lanes, and has room for it from the start"(f) {
    const { at } = (new Hand(false).world.kernel.core as unknown as RustCore).around
    const files: string[] = []
    const asked = (file: string): Promise<BufferSource> => {
      files.push(file)
      return bytesOf(file)
    }
    // Without the area of the disk Worker, which comes behind.
    const areas = { workers: AREAS.workers }
    const { tables, workers } = await loadModules(modulesFrom(asked), at, areas)
    f.equal("files for a start", files.join(), CORE_FILE)
    const spare = tables.buffer.byteLength - laneRoomOf(at, workers)
    f.isTrue(`${spare} bytes are for lanes`, spare >= WINDOW_BYTES)
    f.isTrue(`${spare} bytes are not one page too many`, spare < WINDOW_BYTES + WASM_PAGE)
    await compileForLanes(modulesFrom(asked))
    f.equal("files with lanes", files.join(), `${CORE_FILE},${LANES_FILE}`)
  },
  "every call names only what can be copied"(f) {
    const others = NAMES.filter(({ whole }) =>
      SHAPES.get(whole)?.parts.some(({ kind }) => !COPIED.has(kind)),
    )
    f.equal("calls that need more", others.map(({ whole }) => whole).join(), "")
  },
  "only what a call names is copied"(f) {
    const lanes = new Lanes()
    const program = lanes.program()
    f.isTrue("nothing is left in the room of who was there before", areOf(lanes.room, 0))
    const file = lanes.h.open("/open/a")
    program.bytes.fill(OWN)
    lanes.room.fill(SECRET)
    const path = program.text(PATH, "/open/a")
    const stat = program.now(FS, "path_filestat_ext", AT_CWD, FOLLOW, ...path, STAT, STAT_BYTES)
    f.equal("stat", stat, 0)
    f.equal("read", program.read(file, PAGE), 0)
    f.equal("its count", program.out, PAGE)
    f.isTrue(
      "the file has its bytes",
      areOf(program.bytes.subarray(BUFFER, BUFFER + PAGE), PAGE % 256),
    )
    const named = [path, [STAT, STAT_BYTES], [LIST, PIECE_BYTES], [OUT, 4]] as const
    const isNamed = (at: number): boolean =>
      named.some(([from, bytes]) => at >= from && at < from + bytes)
    const other = lanes.room.findIndex((byte, at) => byte !== SECRET && !isNamed(at))
    f.equal("where the room has something that nobody named", other, -1)
    const told = program.bytes.findIndex(
      (byte, at) => byte !== OWN && !isNamed(at) && !(at >= BUFFER && at < BUFFER + PAGE),
    )
    f.equal("where the window has something that nobody told", told, -1)
    f.equal("calls in TypeScript", lanes.missed.join(), "")
  },
  // Whatever it answers. Most of these fail, and then there is nothing to tell. The time may have any byte in it, so a byte is
  // foreign when it is what the room was filled with each time.
  "no call brings a program what is in the room"(f) {
    const calls = NAMES.flatMap((name) => PLACES.map((place) => ({ ...name, place })))
    for (const { module, name, whole, place } of calls) {
      const shape = SHAPES.get(whole)
      if (!shape) continue
      const args: (number | bigint)[] = shape.wide.map((isWide) => (isWide ? 0n : 0))
      shape.parts.forEach(({ kind, at, count }, index) => {
        if (kind === Kind.I32 || kind === Kind.I64) return
        args[at] = place(index)
        if (kind === Kind.Sized) args[count] = place(index)
        else if (kind !== Kind.Fixed) args[count] = PIECE_BYTES * 2
      })
      const windows = SECRETS.map((secret) => {
        const lanes = new Lanes()
        const program = lanes.program()
        lanes.h.open("/open/a")
        lanes.room.fill(secret)
        void program.call(module, name, ...args)
        return program.bytes
      })
      const at = windows[0]!.findIndex((_, at) =>
        SECRETS.every((secret, i) => windows[i]![at] === secret),
      )
      f.equal(`where ${whole} brings a foreign byte with ${args.join()}`, at, -1)
    }
  },
  "what is in the room decides nothing"(f) {
    const calls = NAMES.filter(({ whole }) =>
      SHAPES.get(whole)?.parts.some(({ kind }) => WITH_LENGTH.has(kind)),
    )
    f.isTrue(`${calls.length} calls have a length`, calls.length > 20)
    for (const call of calls) {
      const [one, other] = LEFT.map((left) => outcomesOf(call, left))
      one!.forEach((outcome, i) => f.equal(call.whole, outcome, other![i]!))
    }
  },
  "a stat tells all, or nothing when it fails"(f) {
    const lanes = new Lanes()
    const program = lanes.program()
    const file = lanes.h.open("/open/a")
    const { bytes, view } = program
    const stats = (path: string, fd: number): Readonly<Record<string, () => number>> => {
      const at = [...program.text(PATH, path), STAT] as const
      return {
        fd_filestat_ext: () => program.now(FS, "fd_filestat_ext", fd, STAT, STAT_BYTES),
        fd_filestat_get: () => program.now(WASI, "fd_filestat_get", fd, STAT),
        path_filestat_ext: () =>
          program.now(FS, "path_filestat_ext", AT_CWD, FOLLOW, ...at, STAT_BYTES),
        path_filestat_get: () => program.now(WASI, "path_filestat_get", AT_CWD, FOLLOW, ...at),
      }
    }
    const area = bytes.subarray(STAT, STAT + STAT_BYTES)
    for (const [name, call] of Object.entries(stats("/open/missing", NO_FILE))) {
      area.fill(OWN)
      f.isTrue(`${name} fails`, call() > 0)
      f.isTrue(`${name} leaves everything as it was`, areOf(area, OWN))
    }
    for (const [name, call] of Object.entries(stats("/open/a", file))) {
      area.fill(OWN)
      f.equal(name, call(), 0)
      f.equal(`${name}: the size`, view.getBigUint64(STAT + SIZE_AT, true), BigInt(PAGE))
      f.equal(`${name}: the device`, view.getUint32(STAT + 4, true), 0)
    }
    // The path is where the answer goes.
    const [at, length] = program.text(STAT, "/open/a")
    const here = program.now(FS, "path_filestat_ext", AT_CWD, FOLLOW, at, length, STAT, STAT_BYTES)
    f.equal("a path in the place of the answer", here, 0)
    f.equal("calls in TypeScript", lanes.missed.join(), "")
  },
  // The answer never is in the room. What the program had there may not be copied over it.
  "what a volume and the system tell stays in the window"(f) {
    const lanes = new Lanes()
    const program = lanes.program()
    const file = lanes.h.open("/open/a")
    const path = program.text(PATH, "/open/a")
    const calls: Readonly<Record<string, Args>> = {
      fd_statfs: [file, STAT, STATFS_BYTES],
      path_statfs: [AT_CWD, FOLLOW, ...path, STAT, STATFS_BYTES],
      sysinfo: [STAT, SYSINFO_BYTES],
    }
    for (const [name, args] of Object.entries(calls)) {
      const bytes = args.at(-1) as number
      program.bytes.fill(OWN, STAT, STAT + bytes)
      f.equal(name, program.now(FS, name, ...args), 0)
      const words = new Uint32Array(program.bytes.slice(STAT, STAT + bytes).buffer)
      const before = words.findIndex((word) => word === OWN * EACH_BYTE)
      f.equal(`${name}: the first word that is as it was`, before, -1)
      f.isTrue(
        `${name}: tells something`,
        words.some((word) => word !== 0),
      )
    }
    f.equal("calls in TypeScript", lanes.missed.join(), "")
  },
  async "a read that has waited goes by its own list"(f) {
    const { lanes, first, second, reads, writes, disturb } = two()
    first.bytes.fill(OWN)
    const reading = first.read(reads, 100)
    f.isTrue("it waits", typeof reading !== "number")
    disturb()
    f.equal("write", await lanes.through(second.write(writes, counted(30), BUFFER * 3)), 0)
    disturb()
    f.equal("read", await lanes.through(reading), 0)
    f.equal("its count", first.out, 30)
    f.isTrue("its bytes", isSame(first.bytes.slice(BUFFER, BUFFER + 30), counted(30)))
    f.isTrue("what is behind them", areOf(first.bytes.subarray(BUFFER + 30), OWN))
    f.equal("calls in TypeScript", lanes.missed.join(), "")
    f.isWhole(lanes.h)
  },
  // One of two that were woken finds nothing any more. A short write waits until all of it has room.
  async "a read and a write that were woken for nothing wait again"(f) {
    const { lanes, first, second, reads, writes, disturb } = two()
    const { kernel } = lanes.h.world
    const programs = [first, second]
    const reading = programs.map((program) => program.read(reads, 100))
    for (const { seat } of programs)
      f.equal("the last wake-up it knows", seat.proc.seen, kernel.proc(seat.proc.slot, P.Wake))
    const third = lanes.child()
    let isOver = false
    void Promise.any(reading).then(() => (isOver = true))
    for (const bytes of [10, 20]) {
      f.equal("write", await lanes.through(third.write(writes, counted(bytes), BUFFER * 3)), 0)
      await lanes.settle()
      f.isTrue(`after ${bytes} bytes somebody has read`, isOver)
    }
    for (const answer of reading) f.equal("read", await lanes.through(answer), 0)
    f.equal(
      "what both got",
      programs
        .map(({ out }) => out)
        .toSorted()
        .join(),
      "10,20",
    )
    for (const { bytes, out } of programs)
      f.isTrue("its bytes", isSame(bytes.slice(BUFFER, BUFFER + out), counted(out)))

    f.equal("fill", await lanes.through(third.write(writes, counted(PIPE_BYTES), BUFFER)), 0)
    const writing = first.write(writes, counted(PAGE))
    f.isTrue("the write waits", typeof writing !== "number")
    f.equal("a small read", await lanes.through(third.read(reads, 100)), 0)
    disturb()
    await lanes.settle()
    f.equal("a large one", await lanes.through(third.read(reads, PIPE_BYTES)), 0)
    f.equal("has nothing of the write", third.out, PIPE_BYTES - 100)
    f.equal("the write", await lanes.through(writing), 0)
    f.equal("its count", first.out, PAGE)
    f.equal("the last read", await lanes.through(third.read(reads, PIPE_BYTES)), 0)
    f.isTrue("the bytes", isSame(third.bytes.slice(BUFFER, BUFFER + third.out), counted(PAGE)))
    f.equal("calls in TypeScript", lanes.missed.join(), "")
    f.isWhole(lanes.h)
  },
  async "a read that waits for more keys keeps those that it has"(f) {
    // The longer one begins where it can wait.
    for (const wanted of [100, STEP]) {
      const { lanes, first, second, master, slave, disturb } = atTerminal(5)
      // What this one has left for its second step is not for the next read.
      longFile(lanes)
      await first.open(LONG, RIGHT_READ)
      f.equal("a long read", await lanes.through(first.read(first.out, 2 * STEP)), 0)
      f.equal("type", await lanes.through(second.write(master, counted(2))), 0)
      const reading = first.read(slave, wanted)
      f.isTrue("it waits", typeof reading !== "number")
      disturb()
      f.equal("type again", await lanes.through(second.write(master, counted(4).subarray(2))), 0)
      await lanes.settle()
      f.equal("type the last", await lanes.through(second.write(master, counted(5).subarray(4))), 0)
      f.equal("read", await lanes.through(reading), 0)
      f.equal("its count", first.out, 5)
      f.isTrue("its bytes", isSame(first.bytes.slice(BUFFER, BUFFER + 5), counted(5)))
      f.equal("what the call leaves", leftOf(lanes, first), "0,0,0")
      f.equal("calls in TypeScript", lanes.missed.join(), "")
      f.isWhole(lanes.h)
    }
  },
  async "a handler ends a read that waits for more keys with those that it has"(f) {
    const { lanes, first, second, master, slave } = atTerminal(5)
    first.handle(Signal.HUP, () => {})
    f.equal("type", await lanes.through(second.write(master, counted(2))), 0)
    const reading = first.read(slave, 100)
    await lanes.settle()
    void second.kill(first.pid, Signal.HUP)
    f.equal("read", await lanes.through(reading), 0)
    f.equal("its count", first.out, 2)
    f.isTrue("its bytes", isSame(first.bytes.slice(BUFFER, BUFFER + 2), counted(2)))
    f.equal("what the call leaves", leftOf(lanes, first), "0,0,0")
    f.equal("calls in TypeScript", lanes.missed.join(), "")
    f.isWhole(lanes.h)
  },
  async "a short write that finds too little room in a terminal prints everything once"(f) {
    const { lanes, first, second, master, slave, disturb } = atTerminal(1)
    const before = SCREEN_BYTES - 100
    f.equal("fill", await lanes.through(first.write(slave, new Uint8Array(before))), 0)
    const writing = first.write(slave, counted(PAGE))
    f.isTrue("it waits", typeof writing !== "number")
    disturb()
    const seen: number[] = []
    while (seen.length < before + PAGE) {
      f.equal("look", await lanes.through(second.read(master, PAGE)), 0)
      seen.push(...second.bytes.subarray(BUFFER, BUFFER + second.out))
    }
    f.equal("write", await lanes.through(writing), 0)
    f.equal("its count", first.out, PAGE)
    f.equal("bytes on the screen", seen.length, before + PAGE)
    f.isTrue("what it has printed", isSame(Uint8Array.from(seen.slice(before)), counted(PAGE)))
    f.equal("what the call leaves", leftOf(lanes, first), "0,0,0")
    f.equal("calls in TypeScript", lanes.missed.join(), "")
    f.isWhole(lanes.h)
  },
  async "a read and a write of a connection wait and move everything once"(f) {
    const lanes = new Lanes()
    f.equal("socketpair", socketPair(lanes.h), 0)
    const one = moved(lanes.h)
    const other = one + 1
    const [first, second] = [lanes.program(), lanes.child()]
    const reading = first.read(one, 100)
    f.isTrue("the read waits", typeof reading !== "number")
    f.equal("write", await lanes.through(second.write(other, counted(30))), 0)
    f.equal("read", await lanes.through(reading), 0)
    f.equal("its count", first.out, 30)
    f.isTrue("its bytes", isSame(first.bytes.slice(BUFFER, BUFFER + 30), counted(30)))

    let written = 0
    let writing: number | Promise<number> = 0
    while (typeof writing === "number") {
      f.equal(`the write behind ${written} bytes`, writing, 0)
      writing = first.write(one, counted(PAGE))
      written += PAGE
    }
    const seen: number[] = []
    while (seen.length < written) {
      f.equal("read", await lanes.through(second.read(other, 1000)), 0)
      seen.push(...second.bytes.subarray(BUFFER, BUFFER + second.out))
    }
    f.equal("the last write", await lanes.through(writing), 0)
    f.equal("its count", first.out, PAGE)
    f.equal("bytes that came", seen.length, written)
    f.isTrue("they are in order", isSame(Uint8Array.from(seen.slice(-PAGE)), counted(PAGE)))
    f.equal("calls in TypeScript", lanes.missed.join(), "")
    f.isWhole(lanes.h)
  },
  async "a handler ends a read that waits"(f) {
    const { result } = await readWithHandler(f, RAN)
    f.equal("read", result, EINTR)
  },
  async "a read goes on after a handler with SA_RESTART"(f) {
    const { result, got } = await readWithHandler(f, RAN_AND_RESTARTS)
    f.equal("read", result, 0)
    f.equal("what it got", got, counted(20).join())
  },
  async "a read sleeps beside a signal that the program leaves for later"(f) {
    // The first waits without a stack of its own, and the second with one.
    for (const bytes of [20, PAGE + 1]) {
      const { lanes, first, second, reads, writes } = two()
      let offers = 0
      first.now(PROC, "signal", Signal.HUP, SignalMode.HANDLE)
      first.seat.dispatch = async () => {
        if (++offers > MOST_OFFERS) throw new Error("it never sleeps")
        return 0
      }
      void second.kill(first.pid, Signal.HUP)
      const reading = first.read(reads, bytes)
      await lanes.settle()
      f.isTrue(`${bytes} bytes: the program hears of it`, offers > 0)
      f.equal(`${bytes} bytes: write`, await lanes.through(second.write(writes, counted(20))), 0)
      f.equal(`${bytes} bytes: read`, await lanes.through(reading), 0)
      f.equal(`${bytes} bytes: what it got`, first.out, 20)
      f.isWhole(lanes.h)
    }
  },
  async "a name that only the page can bring is asked for once, and Ctrl-C ends the wait"(f) {
    for (const [signal, answer] of [
      [Signal.INT, EINTR],
      [USR1, 0],
    ] as const) {
      const lanes = new Lanes()
      const { files, wakes, root } = lanes.h.world
      const questions: Question[] = []
      const what = `signal ${signal}`
      root.awaitNames(BROUGHT)
      files.questions.tell = (question) => questions.push(question)
      const [program, other] = [lanes.program(), lanes.child()]
      let handled = 0
      program.handle(signal, () => void handled++)
      const name = program.text(PATH, `${BROUGHT}/new`)
      const looking = program.call(
        FS,
        "path_filestat_ext",
        AT_CWD,
        FOLLOW,
        ...name,
        STAT,
        STAT_BYTES,
      )
      f.isTrue(`${what}: it waits`, typeof looking !== "number")
      await lanes.settle()
      void other.kill(program.pid, signal)
      await lanes.settle()
      f.equal(`${what}: handlers`, handled, 1)
      root.mkdir(`${BROUGHT}/new`)
      if (files.questions.answer(questions[0]!, 0)) wakes.wakeProcess(program.seat.proc.slot)
      f.equal(`${what}: stat`, await lanes.through(looking), answer)
      f.equal(`${what}: questions`, questions.map((question) => question.name).join(), "new")
      f.equal(`${what}: calls in TypeScript`, lanes.missed.join(), "")
      f.isWhole(lanes.h)
    }
  },
  async "a handler at the end of a call finds what that has told"(f) {
    const { lanes, first, second } = two()
    let told = ""
    const ends = (): string => [OUT, OUT + 4].map((at) => first.view.getUint32(at, true)).join()
    first.handle(Signal.HUP, () => {
      told = ends()
      first.pipe()
    })
    void second.kill(first.pid, Signal.HUP)
    const piping = first.call(PROC, "pipe2", OUT, 0)
    f.isTrue("the handler runs before the call returns", typeof piping !== "number")
    f.equal("the answer of the call", await lanes.through(piping), 0)
    f.isTrue("the pipe has two ends", !ends().startsWith("0,"))
    f.equal("the pipe as the handler sees it", told, ends())
    f.equal("calls in TypeScript", lanes.missed.join(), "")
  },
  async "a sleep ends in time, and tells what is left when a handler cuts it"(f) {
    const { lanes, first, second, disturb } = two()
    first.bytes.fill(OWN, OUT, OUT + 16)
    const short = first.sleep(3)
    disturb()
    f.equal("a short sleep", await lanes.through(short), 0)
    f.isTrue("nothing is left of it", areOf(first.bytes.subarray(OUT, OUT + 16), OWN))
    first.handle(Signal.HUP, disturb)
    first.view.setBigUint64(OUT, 0n, true)
    first.view.setUint32(OUT + 8, 0, true)
    const sleeping = first.sleep(900)
    await lanes.settle()
    void second.kill(first.pid, Signal.HUP)
    f.equal("a sleep that is cut off", await lanes.through(sleeping), -EINTR)
    const left = first.view.getUint32(OUT + 8, true) / 1e6
    f.isTrue(`${left} ms of 900 are left`, left > 0 && left < 900)
    f.equal("calls in TypeScript", lanes.missed.join(), "")
  },
  async "sigtimedwait ends in time or with its signal"(f) {
    const { lanes, first, second, disturb } = two()
    const set = bit(Signal.INT)
    await first.mask(MaskChange.Block, set)
    const take = (milliseconds: number): number | Promise<number> => {
      first.view.setBigUint64(MASK, set, true)
      first.view.setBigUint64(TIME, 0n, true)
      first.view.setUint32(TIME + 8, milliseconds * 1e6, true)
      return first.call(PROC, "sigtimedwait", MASK, OUT, INFO, TIME)
    }
    f.equal("without a signal", await lanes.through(take(2)), -EAGAIN)
    first.bytes.fill(OWN, INFO, INFO + 24)
    const taking = take(900)
    disturb()
    void second.kill(first.pid, Signal.INT)
    f.equal("with one", await lanes.through(taking), 0)
    f.equal("the signal", first.out, Signal.INT)
    // Nobody knows more of a signal that `kill` has sent.
    f.isTrue("what there is to know", areOf(first.bytes.subarray(INFO, INFO + 24), 0))
    f.equal("calls in TypeScript", lanes.missed.join(), "")
  },
  async "a lane runs a pending handler before a mask change or a masked wait"(f) {
    for (const name of ["signal_mask", "ppoll", "epoll_pwait", "sigsuspend"] as const) {
      const { lanes, first, second, disturb } = two()
      const epoll = first.now(PROC, "epoll_create1", 0)
      let ran = 0
      first.handle(Signal.HUP, () => {
        ran++
        disturb()
        if (name === "sigsuspend") first.handle(Signal.INT, () => void ran++)
      })
      first.view.setBigUint64(MASK, bit(Signal.HUP), true)
      first.bytes.fill(0, LIST, LIST + 48)
      const args = {
        signal_mask: [MaskChange.Set, MASK, OUT],
        ppoll: [LIST, BUFFER, 1, OUT, MASK],
        epoll_pwait: [epoll, BUFFER, 1, 0n, MASK, OUT],
        sigsuspend: [MASK, 8],
      } satisfies Record<string, Args>
      await second.kill(first.pid, Signal.HUP)
      const waiting = first.call(PROC, name, ...args[name])
      if (name === "sigsuspend") {
        await lanes.settle()
        await second.kill(first.pid, Signal.INT)
      }
      f.equal(name, await lanes.through(waiting), name === "sigsuspend" ? -EINTR : 0)
      f.equal("handlers", ran, name === "sigsuspend" ? 2 : 1)
      f.equal("calls in TypeScript", lanes.missed.join(), "")
      await first.mask(MaskChange.Block, 0n, OUT)
      f.equal(
        "mask afterwards",
        first.view.getBigUint64(OUT, true),
        name === "signal_mask" ? bit(Signal.HUP) : 0n,
      )
    }
  },
  async "cancellation before a masked lane wait ends it but a mask change still runs"(f) {
    for (const name of ["sigsuspend", "ppoll", "epoll_pwait", "signal_mask"] as const) {
      const { lanes, first, second, reads } = two()
      const epoll = first.now(PROC, "epoll_create1", 0)
      let ran = 0
      first.handle(Signal.HUP, () => void ran++, RAN | NO_RESTART)
      first.view.setBigUint64(MASK, bit(Signal.HUP), true)
      putQuestions(first.view, LIST, [toRead(reads)])
      const args = {
        sigsuspend: [MASK, 8],
        ppoll: [LIST, BUFFER, 1, OUT, MASK],
        epoll_pwait: [epoll, BUFFER, 1, -1n, MASK, OUT],
        signal_mask: [MaskChange.Set, MASK, OUT],
      } satisfies Record<string, Args>
      await second.kill(first.pid, Signal.HUP)
      const result = first.call(PROC, name, ...args[name])
      await lanes.settle()
      const changes = name === "signal_mask"
      f.equal(name, await Promise.race([result, "parked"]), changes ? 0 : -EINTR)
      f.equal("handler count", ran, 1)
      if (changes) f.equal("mask before the change", first.view.getBigUint64(OUT, true), 0n)
      f.equal("calls in TypeScript", lanes.missed.join(), "")
      const blocked = lanes.h.world.kernel.proc(first.seat.proc.slot, P.Blocked)
      f.equal("mask after cancellation", blocked, changes ? 1 << Signal.HUP : 0)
    }
  },
  async "a masked wait of a lane sees a signal that has come, also when the lock is taken"(f) {
    for (const isBusy of [false, true]) {
      const { lanes, first, second, reads } = two()
      const epoll = first.now(PROC, "epoll_create1", 0)
      let ran = 0
      first.handle(Signal.HUP, () => void ran++)
      await first.mask(MaskChange.Block, bit(Signal.HUP))
      const waits = {
        poll: () => first.call(PROC, "ppoll", LIST, BUFFER, 2, OUT, MASK),
        epoll_wait: () => first.call(PROC, "epoll_pwait", epoll, BUFFER, 1, 1n, MASK, OUT),
      }
      for (const [name, wait] of Object.entries(waits)) {
        const before = ran
        first.view.setBigUint64(MASK, 0n, true)
        putQuestions(first.view, LIST, [toRead(reads), inTime(Clock.MONOTONIC, 0)])
        await second.kill(first.pid, Signal.HUP)
        const busy = isBusy ? busyAt(lanes, name) : undefined
        f.equal(name, await lanes.through(wait()), -EINTR)
        lanes.onCall = () => {}
        f.equal(`${name}: handlers`, ran, before + 1)
        if (busy) f.isTrue(`${name}: the lock was taken only once`, busy() > 1)
        await first.mask(MaskChange.Block, 0n, OUT)
        f.equal(`${name}: the mask`, first.view.getBigUint64(OUT, true), bit(Signal.HUP))
      }
      f.equal("calls in TypeScript", lanes.missed.join(), "")
    }
  },
  async "a lane's wait for no time ends when its program leaves the signal for later"(f) {
    const { lanes, first, second, reads } = two()
    first.handle(Signal.HUP, () => {})
    first.seat.dispatch = () => 0
    await first.mask(MaskChange.Block, bit(Signal.HUP))
    first.view.setBigUint64(MASK, 0n, true)
    putQuestions(first.view, LIST, [toRead(reads), inTime(Clock.MONOTONIC, 0)])
    await second.kill(first.pid, Signal.HUP)
    const waits = busyAt(lanes, "poll")
    f.equal("ppoll", await lanes.through(first.call(PROC, "ppoll", LIST, BUFFER, 2, OUT, MASK)), 0)
    f.equal("answers", first.out, 1)
    f.isTrue("the lock was taken only once", waits() > 1)
    f.equal("signal_pending", first.now(PROC, "signal_pending", INFO), 0)
    f.equal("what still waits", first.view.getBigUint64(INFO, true), bit(Signal.HUP))
    f.equal("calls in TypeScript", lanes.missed.join(), "")
  },
  async "sigsuspend lets a signal in and puts the mask back"(f) {
    const { lanes, first, second, disturb } = two()
    let ran = 0
    await first.mask(MaskChange.Block, bit(Signal.HUP))
    first.handle(Signal.HUP, () => {
      ran++
      disturb()
    })
    first.view.setBigUint64(MASK, 0n, true)
    const waiting = first.call(PROC, "sigsuspend", MASK, 8)
    await lanes.settle()
    void second.kill(first.pid, Signal.HUP)
    f.equal("sigsuspend", await lanes.through(waiting), -EINTR)
    f.equal("how often the handler ran", ran, 1)
    await first.mask(MaskChange.Block, 0n, OUT)
    f.equal("the mask afterwards", first.view.getBigUint64(OUT, true), bit(Signal.HUP))
    f.equal("calls in TypeScript", lanes.missed.join(), "")
  },
  async "epoll waits with another mask, for an event, a signal or so long"(f) {
    const { lanes, first, disturb } = two()
    const [COUNT, NAMED] = [8, 0x1234_5678_9abcn]
    const event = first.now(PROC, "eventfd", 0, 0)
    const epoll = first.now(PROC, "epoll_create1", 0)
    first.view.setUint32(EVENT, Ready.In, true)
    first.view.setBigUint64(EVENT + 8, NAMED, true)
    f.equal("epoll_ctl", first.now(PROC, "epoll_ctl", epoll, Ctl.ADD, event, EVENT), 0)
    const other = lanes.child()
    let ran = 0
    first.handle(Signal.HUP, () => void ran++)
    await first.mask(MaskChange.Block, bit(Signal.HUP))
    const wait = (ns: bigint): number | Promise<number> => {
      first.view.setBigUint64(MASK, 0n, true)
      return first.call(PROC, "epoll_pwait", epoll, BUFFER, 2, ns, MASK, OUT)
    }
    const isOver = async (what: string, answer: number, events: number): Promise<void> => {
      if (answer === 0) f.equal(`${what}: events`, first.out, events)
      await first.mask(MaskChange.Block, 0n, OUT)
      f.equal(`${what}: the mask`, first.view.getBigUint64(OUT, true), bit(Signal.HUP))
    }
    const heard = wait(-1n)
    disturb()
    await lanes.settle()
    f.equal("the event", await other.write(event, Uint8Array.of(1, 0, 0, 0, 0, 0, 0, 0)), 0)
    f.equal("it hears that", await lanes.through(heard), 0)
    f.equal("what", first.view.getUint32(BUFFER, true), Ready.In)
    f.equal("the program's own word", first.view.getBigUint64(BUFFER + 8, true), NAMED)
    await isOver("it hears that", 0, 1)
    f.equal("read", await first.read(event, COUNT), 0)
    f.equal("so long", await lanes.through(wait(1_000_000n)), 0)
    await isOver("so long", 0, 0)
    const cut = wait(-1n)
    await lanes.settle()
    void other.kill(first.pid, Signal.HUP)
    f.equal("a signal", await lanes.through(cut), -EINTR)
    f.equal("how often the handler ran", ran, 1)
    await isOver("a signal", -EINTR, 0)
    f.equal("calls in TypeScript", lanes.missed.join(), "")
  },
  async "waitid tells which child has ended"(f) {
    const { lanes, first, second, disturb } = two()
    const waiting = first.call(PROC, "waitid", WaitId.ALL, 0, WaitOption.EXITED, OUT)
    disturb()
    await lanes.settle()
    lanes.h.world.processes.end(second.seat.proc.slot, 0)
    f.equal("waitid", await lanes.through(waiting), 0)
    const words = Array.from({ length: 8 }, (_, i) => first.view.getInt32(OUT + i * 4, true))
    f.isTrue(`the child ${second.pid} in ${words.join()}`, words.includes(second.pid))
    f.equal("calls in TypeScript", lanes.missed.join(), "")
  },
  // Opened twice, the other side would see an end that is there, goes away and comes again.
  async "each end of a FIFO is opened once"(f) {
    const { lanes, first, second, disturb } = two()
    const { words } = lanes.h.world
    makeFifo(lanes.h.world)
    const row = (): Int32Array => {
      const rows = Array.from(
        { length: ModuleRows.MAX_FIFOS },
        (_, i) => FIFO_BASE + i * Fifo.WORDS,
      )
      const at = rows.find((at) => words[at + Fifo.Inode] !== 0)!
      return words.subarray(at, at + Fifo.WORDS)
    }
    const opens = (): string => [row()[Fifo.ReaderOpens]!, row()[Fifo.WriterOpens]!].join()
    const readers = (): number => words[PIPE_BASE + row()[Fifo.Pipe]! * Pipe.WORDS + Pipe.Readers]!
    const reading = first.open(FIFO, RIGHT_READ)
    f.isTrue("the reader waits", typeof reading !== "number")
    f.equal("how often each end was opened", opens(), "1,0")
    f.equal("readers while it waits", readers(), 1)
    disturb()
    const writing = second.open(FIFO, RIGHT_WRITE)
    f.equal("the reader", await lanes.through(reading), 0)
    f.equal("the writer", await lanes.through(writing), 0)
    f.equal("and in the end", opens(), "1,1")
    f.equal("write", await lanes.through(second.write(second.out, counted(9))), 0)
    f.equal("read", await lanes.through(first.read(first.out, 100)), 0)
    f.isTrue("the bytes", isSame(first.bytes.slice(BUFFER, BUFFER + 9), counted(9)))
    f.equal("calls in TypeScript", lanes.missed.join(), "")
    f.isWhole(lanes.h)
  },
  async "a long write goes out whole while others call"(f) {
    const { lanes, first, second, reads, writes, disturb } = two()
    const all = counted(PIPE_BYTES + 3 * STEP)
    f.equal("the first write", await lanes.through(first.write(writes, all.subarray(0, 60_000))), 0)
    const rest = all.subarray(60_000)
    first.bytes.set(rest, BUFFER)
    const pieces = first.list([BUFFER, STEP], [BUFFER + STEP, rest.length - STEP])
    const writing = first.call(WASI, "fd_write", writes, ...pieces, OUT)
    const came: Uint8Array[] = []
    let bytes = 0
    while (bytes < all.length) {
      disturb()
      f.equal("read", await lanes.through(second.read(reads, 5000)), 0)
      came.push(second.bytes.slice(BUFFER, BUFFER + second.out))
      bytes += second.out
      if (second.out === 0) throw new Error("the pipe is at its end")
      await lanes.settle()
    }
    f.equal("the second write", await lanes.through(writing), 0)
    f.equal("its count", first.out, all.length - 60_000)
    f.isTrue("the bytes come in order", isSame(Buffer.concat(came), all))
    f.equal("calls in TypeScript", lanes.missed.join(), "")
    f.isWhole(lanes.h)
  },
  async "a read waits for the disk"(f) {
    const { lanes, first, disturb } = two(new Lanes(true))
    const all = longFile(lanes)
    f.equal("open", await first.open(LONG, RIGHT_READ), 0)
    const fd = first.out
    const rewind = (): number => first.now(WASI, "fd_seek", fd, 0n, Whence.SET, STAT)
    for (const [bytes, index] of [
      [100, 0],
      [all.length, 3],
    ] as const) {
      rewind()
      const file = new ColdFile(lanes.h, LONG, index)
      const reading = first.read(fd, bytes, BUFFER * 2)
      await lanes.settle()
      f.isTrue(`${bytes} bytes: the disk is asked`, file.isAsked)
      disturb()
      file.answer()
      f.equal(`${bytes} bytes: read`, await lanes.through(reading), 0)
      f.equal(`${bytes} bytes: its count`, first.out, bytes)
      const got = first.bytes.slice(BUFFER * 2, BUFFER * 2 + bytes)
      f.isTrue(`${bytes} bytes: what it got`, isSame(got, all.subarray(0, bytes)))
    }
    f.equal("calls in TypeScript", lanes.missed.join(), "")
    f.isWhole(lanes.h)
  },
  // As on Linux, where a read of a file never ends for that.
  async "a read goes on however often its page goes out of memory again"(f) {
    for (const [what, index, bytes] of [
      ["its first page", 0, 100],
      ["a page in the middle", 3, 5 * PAGE],
    ] as const) {
      const { lanes, first } = two(new Lanes(true))
      const all = longFile(lanes)
      await first.open(LONG, RIGHT_READ)
      const file = new ColdFile(lanes.h, LONG, index)
      const reading = first.read(first.out, bytes, BUFFER * 2)
      let asked = 0
      await lanes.settle()
      for (; asked < MANY_LOADS && file.isAsked; asked++) {
        file.answerInVain()
        await lanes.settle()
      }
      f.equal(`${what}: how often it asks`, asked, MANY_LOADS)
      file.answer()
      f.equal(`${what}: read`, await lanes.through(reading), 0)
      f.equal(`${what}: its count`, first.out, bytes)
      const got = first.bytes.slice(BUFFER * 2, BUFFER * 2 + bytes)
      f.isTrue(`${what}: what it got`, isSame(got, all.subarray(0, bytes)))
      f.equal(`${what}: calls in TypeScript`, lanes.missed.join(), "")
      f.isWhole(lanes.h)
    }
  },
  // Those that come together may push each other out.
  async "a read whose page went out of memory again asks for fewer each time"(f) {
    const { lanes, first } = two(new Lanes(true))
    const all = longFile(lanes, LONG_PAGES)
    await first.open(LONG, RIGHT_READ)
    const file = new ColdFile(lanes.h, LONG)
    const reading = first.read(first.out, all.length, BUFFER * 2)
    for (const [time, pages] of FEWER_PAGES.entries()) {
      await lanes.settle()
      f.isTrue(`it asks, time ${time}`, file.isAsked)
      f.equal(`pages, time ${time}`, file.count, pages)
      if (time < FEWER_PAGES.length - 1) file.answerInVain()
    }
    file.answer()
    f.equal("read", await lanes.through(reading), 0)
    f.equal("its count", first.out, all.length)
    f.isWhole(lanes.h)
  },
  async "a read gets on when there is room for one of its pages only"(f) {
    const PAGES = 5
    for (const [what, from, bytes] of [
      ["a few bytes on two pages", PAGE - 100, 200],
      ["two pages", 0, 2 * PAGE],
      ["a long one", 100, (PAGES - 1) * PAGE],
    ] as const) {
      const { lanes, first } = two(new Lanes(true))
      const all = longFile(lanes, PAGES)
      await first.open(LONG, RIGHT_READ)
      const fd = first.out
      first.now(WASI, "fd_seek", fd, BigInt(from), Whence.SET, STAT)
      const pages = Array.from({ length: PAGES }, (_, index) => new ColdFile(lanes.h, LONG, index))
      const reading = first.read(fd, bytes, BUFFER * 2)
      let asked: ColdFile | undefined
      let waits = 0
      do {
        await lanes.settle()
        asked = pages.find((page) => page.isAsked)
        for (const page of pages) page.leave()
        asked?.answer()
      } while (asked && ++waits < MANY_LOADS)
      f.isTrue(`${what}: it asks for ever`, waits < MANY_LOADS)
      for (const page of pages) page.comeBack()
      f.equal(`${what}: read`, await lanes.through(reading), 0)
      f.equal(`${what}: its count`, first.out, bytes)
      const got = first.bytes.slice(BUFFER * 2, BUFFER * 2 + bytes)
      f.isTrue(`${what}: what it got`, isSame(got, all.subarray(from, from + bytes)))
      f.equal(`${what}: calls in TypeScript`, lanes.missed.join(), "")
      f.isWhole(lanes.h)
    }
  },
  // A handler can jump out of a wait, and then nobody takes the answer of the disk.
  async "an answer of the disk that nobody has taken is not for the next read"(f) {
    const { lanes, first } = two(new Lanes(true))
    const all = longFile(lanes)
    await first.open(LONG, RIGHT_READ)
    const page = new ColdFile(lanes.h, LONG, 1)
    const fd = first.out
    for (const isLeft of [false, true]) {
      if (isLeft) page.answerInVain()
      page.leave()
      first.now(WASI, "fd_seek", fd, BigInt(PAGE - 100), Whence.SET, STAT)
      const reading = first.read(fd, 200, BUFFER * 2)
      await lanes.settle()
      f.isTrue("it asks", page.isAsked)
      f.equal("for so many pages", page.count, 1)
      page.answer()
      f.equal("read", await lanes.through(reading), 0)
      f.equal("its count", first.out, 200)
      const got = first.bytes.slice(BUFFER * 2, BUFFER * 2 + 200)
      f.isTrue("what it got", isSame(got, all.subarray(PAGE - 100, PAGE + 100)))
    }
    f.equal("calls in TypeScript", lanes.missed.join(), "")
    f.isWhole(lanes.h)
  },
  // Every look at the file sees somebody in the middle of a change, unless that one can't have the lock.
  async "a read goes on while somebody writes its file all the time"(f) {
    for (const [what, name] of [
      ["from its first step on", "read"],
      ["from its second step on", "read_at"],
    ] as const) {
      const { lanes, first } = two(new Lanes(true))
      const all = longFile(lanes)
      await first.open(LONG, RIGHT_READ)
      const { w, at } = lanes.h.world.files
      const seq = at.inode + lanes.h.look(LONG).ino * InodeField.WORDS + InodeField.SEQ
      const before = w[seq]!
      lanes.onCall = (call) => {
        if (call === name) w[seq] = before | 1
      }
      const reading = lanes.through(first.read(first.out, all.length, BUFFER * 2))
      f.equal(`${what}: read`, await reading, 0)
      f.equal(`${what}: somebody writes`, w[seq], before | 1)
      w[seq] = before
      f.equal(`${what}: its count`, first.out, all.length)
      const got = first.bytes.slice(BUFFER * 2, BUFFER * 2 + all.length)
      f.isTrue(`${what}: what it got`, isSame(got, all))
      f.equal(`${what}: calls in TypeScript`, lanes.missed.join(), "")
      f.isWhole(lanes.h)
    }
  },
  async "a read goes on when somebody begins to watch its file"(f) {
    const { lanes, first } = two(new Lanes(true))
    const all = longFile(lanes)
    await first.open(LONG, RIGHT_READ)
    lanes.onCall = (call) => {
      if (call === "read_at") hearOf(lanes.h, Change.READ)
    }
    f.equal("read", await lanes.through(first.read(first.out, all.length, BUFFER * 2)), 0)
    hearOf(lanes.h, 0)
    f.equal("its count", first.out, all.length)
    f.equal("calls in TypeScript", lanes.missed.join(), "")
    f.isWhole(lanes.h)
  },
  // The first step has moved the position over all of it by then.
  async "a write waits for pages when others have them before its next step"(f) {
    const { lanes, first } = two(new Lanes(true))
    const { h } = lanes
    const all = counted(LONG_PAGES * PAGE)
    f.equal("open", await first.open(SAVED, RIGHT_WRITE, Open.CREAT), 0)
    const fd = first.out
    const { w } = h.world.files
    let [steps, taken] = [0, 0]
    lanes.onCall = (call) => {
      if (call !== "take_pages" || ++steps !== 2) return
      taken = w[Head.PAGES_LEFT]! - 1
      w[Head.PAGES_LEFT] = 1
    }
    const writing = first.write(fd, all)
    await lanes.settle()
    f.isTrue("others have the pages", taken > 0)
    f.equal("it waits for room", askedFor(h), LOAD_ROOM)
    w[Head.PAGES_LEFT]! += taken
    answerAll(h)
    f.equal("write", await lanes.through(writing), 0)
    f.equal("its count", first.out, all.length)
    f.equal("open to read", await first.open(SAVED, RIGHT_READ), 0)
    f.equal("read", await lanes.through(first.read(first.out, all.length, BUFFER * 2)), 0)
    const got = first.bytes.slice(BUFFER * 2, BUFFER * 2 + all.length)
    f.isTrue("the file has its bytes", isSame(got, all))
    f.equal("calls in TypeScript", lanes.missed.join(), "")
    f.isWhole(h)
  },
  // Else a full system would have a write of many steps with one page each.
  async "a write takes all pages that its next step needs, or waits for them"(f) {
    const MOST_LEFT = 100
    let waits = 0
    for (let left = 1; left <= MOST_LEFT; left++) {
      const { lanes, first } = two(new Lanes(true))
      const { h } = lanes
      const all = counted(LONG_PAGES * PAGE)
      await first.open(SAVED, RIGHT_WRITE, Open.CREAT)
      const { w } = h.world.files
      let [steps, taken] = [0, 0]
      lanes.onCall = (call) => {
        if (call !== "take_pages" || ++steps !== 2) return
        taken = w[Head.PAGES_LEFT]! - left
        w[Head.PAGES_LEFT] = left
      }
      const writing = first.write(first.out, all)
      await lanes.settle()
      const hasWaited = askedFor(h) === LOAD_ROOM
      w[Head.PAGES_LEFT]! += taken
      if (hasWaited) answerAll(h)
      f.equal(`with ${left} pages: write`, await lanes.through(writing), 0)
      f.equal(`with ${left} pages: its count`, first.out, all.length)
      f.equal(`with ${left} pages: its steps`, steps, hasWaited ? 3 : 2)
      f.isWhole(h)
      if (!hasWaited) break
      waits++
    }
    f.isTrue(`it waited with up to ${waits} pages`, waits > 0 && waits < MOST_LEFT)
  },
  // A broken inode cannot change kind on retry. A prefix already delivered still counts.
  async "a read that can't go on here ends with its part"(f) {
    const COLD = 3
    const { lanes, first } = two(new Lanes(true))
    const all = longFile(lanes)
    await first.open(LONG, RIGHT_READ)
    const fd = first.out
    const file = new ColdFile(lanes.h, LONG, COLD)
    const reading = first.read(fd, all.length, BUFFER * 2)
    await lanes.settle()
    answerAll(lanes.h, -Errno.IO)
    f.equal("read", await lanes.through(reading), 0)
    f.equal("its count", first.out, COLD * PAGE)
    f.equal("tell", first.now(WASI, "fd_tell", fd, OUT), 0)
    f.equal("the position", first.view.getBigUint64(OUT, true), BigInt(COLD * PAGE))
    const next = first.read(fd, 10)
    await lanes.settle()
    file.answer()
    f.equal("the next read", await lanes.through(next), 0)
    f.equal("both reads stay in Rust", lanes.missed.join(), "")
    f.isWhole(lanes.h)
  },
  async "a file that is broken when a read goes on ends everybody, and says which one"(f) {
    const { lanes, first } = two(new Lanes(true))
    const all = longFile(lanes)
    await first.open(LONG, RIGHT_READ)
    const fd = first.out
    const file = new ColdFile(lanes.h, LONG, 3)
    const reading = first.read(fd, all.length, BUFFER * 2)
    await lanes.settle()
    const inode = takeKind(lanes.h, fd)
    file.answer()
    const end = await lanes.through(reading).then(String, (error: unknown) => error)
    f.isTrue(`it ends with an error: ${end}`, end instanceof Error)
    const place = (inode << BrokenWord.PLACE_BITS) | BROKEN.InodeOfWrongType
    f.equal("the place and row", lanes.h.world.words[G.Broken], place)
  },
  // Another thread goes to another directory meanwhile.
  async "a path starts in the directory where the program was when the call began"(f) {
    const { lanes, first } = two(new Lanes(true))
    const { h } = lanes
    const { task, world } = h
    const other = secondThread(h)
    f.equal("mkdir", first.makeDirectory("/open/cold"), 0)
    const isThere = forgetNames(h, "/open/cold")
    f.equal("chdir", world.by.chdir(task, "/open"), 0)
    const opening = first.open("cold/new", RIGHT_READ, Open.CREAT)
    f.isTrue("it waits for the names", typeof opening !== "number")
    await lanes.settle()
    f.equal("chdir of the other thread", world.by.chdir(other, "/"), 0)
    isThere()
    answerAll(h)
    f.equal("what it answers", await lanes.through(opening), 0)
    f.equal("calls in TypeScript", lanes.missed.join(), "")
    f.equal("a kept file", world.kernel.proc(task.slot, P.Uses), 0)
    f.equal("the file", h.stat("/open/cold/new"), 0)
    f.isWhole(h)
  },
  // As the Worker of the lanes ends it. The error has to come back as it is, or the program would end with it.
  async "a handler that jumps away ends the call that waits, and only that"(f) {
    const jumped = new Error("the program is somewhere else")
    const { lanes, first, second, reads, writes } = two()
    const { kernel } = lanes.h.world
    makeFifo(lanes.h.world)
    first.handle(Signal.HUP, () => {
      throw jumped
    })
    const calls: Readonly<Record<string, () => number | Promise<number>>> = {
      "a short read": () => first.read(reads, 100),
      "a long read": () => first.read(reads, 2 * STEP),
      "a sleep": () => first.sleep(900),
      "an open of a FIFO": () => first.open(FIFO, RIGHT_READ),
    }
    for (const [what, make] of Object.entries(calls)) {
      const waiting = make()
      f.isTrue(`${what} waits`, typeof waiting !== "number")
      await lanes.settle()
      void second.kill(first.pid, Signal.HUP)
      const thrown = await lanes.through(waiting).catch((error: unknown) => error)
      f.isTrue(`${what} ends with ${String(thrown)}`, thrown === jumped)
      endLeft(first.seat)
      f.equal(`${what}: a kept file`, kernel.proc(first.seat.proc.slot, P.Uses), 0)
      // The jump puts the mask back.
      f.equal(`${what}: the mask`, await lanes.through(first.mask(MaskChange.Set, 0n)), 0)
      f.equal(`${what}: write`, await lanes.through(second.write(writes, counted(9))), 0)
      f.equal(`${what}: read`, await lanes.through(first.read(reads, 100)), 0)
      f.equal(`${what}: its count`, first.out, 9)
      f.equal(`${what}: another sleep`, await lanes.through(first.sleep(1)), 0)
    }
    f.equal("calls in TypeScript", lanes.missed.join(), "")
    f.isWhole(lanes.h)
  },
  async "a FIFO that a handler has interrupted is opened anew"(f) {
    const { lanes, first, second } = two()
    makeFifo(lanes.h.world)
    let ran = 0
    first.handle(Signal.HUP, () => void ran++, RAN_AND_RESTARTS)
    const reading = first.open(FIFO, RIGHT_READ)
    await lanes.settle()
    void second.kill(first.pid, Signal.HUP)
    await lanes.settle()
    f.equal("how often the handler ran", ran, 1)
    const writing = second.open(FIFO, RIGHT_WRITE)
    f.equal("the reader", await lanes.through(reading), 0)
    f.equal("the writer", await lanes.through(writing), 0)
    f.equal("write", await lanes.through(second.write(second.out, counted(9))), 0)
    f.equal("read", await lanes.through(first.read(first.out, 100)), 0)
    f.equal("its count", first.out, 9)
    f.equal("calls in TypeScript", lanes.missed.join(), "")
    f.isWhole(lanes.h)
  },
  // Made from the start again, it would add its bytes twice.
  async "a write that waits until the disk has it is made once"(f) {
    const { lanes, first, disturb } = two(new Lanes(true))
    const { files, wakes } = lanes.h.world
    const flags = FdFlag.APPEND | FdFlag.SYNC
    f.equal("open", await first.open(SAVED, RIGHT_WRITE, Open.CREAT, flags), 0)
    const fd = first.out
    let made = 0
    const calls: Readonly<Record<string, () => number | Promise<number>>> = {
      fd_write: () => first.write(fd, counted(10)),
      fd_pwrite: () => first.call(WASI, "fd_pwrite", fd, ...first.list([BUFFER, 10]), 0n, OUT),
    }
    for (const [name, make] of Object.entries(calls))
      for (const errno of [0, Errno.IO]) {
        const what = `${name} that ends with ${errno}`
        const { size } = lanes.h.look(SAVED)
        first.view.setUint32(OUT, 0, true)
        made = 0
        lanes.onCall = () => void made++
        const writing = make()
        lanes.onCall = () => {}
        f.isTrue(`${what} waits`, typeof writing !== "number")
        await lanes.settle()
        f.equal(`${what}: writes`, made, 1)
        if (name === "fd_write") f.equal(`${what}: the size`, lanes.h.look(SAVED).size, size + 10)
        const [wanted, done] = [files.w[Head.SYNC_WANT]!, files.w[Head.SYNC_DONE]!]
        f.equal(`${what}: how often the disk is asked`, wanted - done, 1)
        disturb()
        files.w[Head.SYNC_ERRNO] = errno
        files.w[Head.SYNC_DONE] = wanted
        wakes.diskAnswered()
        f.equal(what, await lanes.through(writing), errno)
        f.equal(`${what}: its count`, first.out, errno === 0 ? 10 : 0)
      }
    f.equal("calls in TypeScript", lanes.missed.join(), "")
    f.isWhole(lanes.h)
  },
  async "a long file is opened once when that empties it"(f) {
    const { lanes, first } = two()
    makeFarApart(lanes.h, LONG)
    f.equal("another open", await first.open("/open/b", RIGHT_READ), 0)
    const before = first.out
    const waits = busyAt(lanes, "truncate")
    f.equal("open", await lanes.through(first.open(LONG, RIGHT_WRITE, Open.TRUNC)), 0)
    // The open itself makes the first cut. One more is left.
    f.equal("cuts after the open that waited for the lock", waits(), 1)
    f.equal("the descriptor", first.out, before + 1)
    f.equal("the size", lanes.h.look(LONG).size, 0)
    f.equal("calls in TypeScript", lanes.missed.join(), "")
    f.isWhole(lanes.h)
  },
  // The first try has kept something for the disk by then, and hands the open file on to the next one.
  async "a long file that can't be emptied leaves no descriptor"(f) {
    const { lanes, first } = two(new Lanes(true))
    const { h } = lanes
    makeFarApart(h, LONG)
    f.equal("another open", await first.open("/open/b", RIGHT_READ), 0)
    const before = first.out
    const disk = new ColdFile(h, "/open/a")
    disk.comeBack()
    const tell = forgetName(h, LONG)
    let asked = 0
    lanes.onLook = () => {
      // It answers before the call looks, so that doesn't wait.
      asked++
      tell()
      disk.answerInVain()
    }
    let cuts = 0
    lanes.failsWith = (name) => (name === "truncate" && ++cuts > 0 ? Errno.IO : undefined)
    f.equal("open", await lanes.through(first.open(LONG, RIGHT_WRITE, Open.TRUNC)), Errno.IO)
    f.equal("how often it asks the disk", asked, 1)
    f.equal("steps after the first one", cuts, 1)
    lanes.onLook = () => {}
    lanes.failsWith = () => undefined
    f.equal("the next open", await first.open("/open/b", RIGHT_READ), 0)
    f.equal("its descriptor", first.out, before + 1)
    f.equal("calls in TypeScript", lanes.missed.join(), "")
    f.isWhole(h)
  },
  // A signal ends neither of them, and it would look as if one had.
  async "a file is cut in several steps while others have the lock"(f) {
    const { lanes, first } = two()
    const calls: Readonly<Record<string, () => number | Promise<number>>> = {
      path_truncate: () =>
        first.call(FS, "path_truncate", AT_CWD, ...first.text(PATH, LONG), BigInt(PAGE)),
      fd_filestat_set_size: () => first.call(WASI, "fd_filestat_set_size", first.out, BigInt(PAGE)),
    }
    // Both cuts get the time before each try. JavaScript cannot wrap truncate_at, which takes vectors.
    const { core } = lanes.h.world.kernel
    if (!(core instanceof TimedCore)) throw new Error("no clock for the cut")
    for (const [name, cut] of Object.entries(calls)) {
      makeFarApart(lanes.h, LONG)
      f.equal("open", await first.open(LONG, RIGHT_WRITE), 0)
      const { disturb, waits } = busyEveryOtherTry(lanes)
      let tries = 0
      core.beforeTime = () => {
        tries++
        disturb()
      }
      f.equal(name, await lanes.through(cut()), 0)
      core.beforeTime = undefined
      f.equal(`${name}: steps that waited for the lock`, waits(), 2)
      f.equal(`${name}: each of them was tried again`, tries, 4)
      f.equal(`${name}: the size`, lanes.h.look(LONG).size, PAGE)
    }
    f.equal("calls in TypeScript", lanes.missed.join(), "")
    f.isWhole(lanes.h)
  },
  async "a file gets a long write from two places of the window"(f) {
    const { lanes, first, disturb } = two()
    const [one, other] = [30_000, 35_536]
    const all = counted(one + other)
    f.equal("open", await first.open("/open/b", RIGHT_READ | RIGHT_WRITE), 0)
    const fd = first.out
    const pages = new Set<string>()
    lanes.onCall = (name) => {
      if (name !== "reap") pages.add(name)
    }
    first.bytes.set(all.subarray(0, one), BUFFER + 1)
    first.bytes.set(all.subarray(one), BUFFER + PIPE_BYTES)
    const pieces = first.list([BUFFER + 1, one], [BUFFER + PIPE_BYTES, other])
    f.equal("write", await lanes.through(first.call(WASI, "fd_write", fd, ...pieces, OUT)), 0)
    f.equal("its count", first.out, all.length)
    f.equal("how it went", Array.from(pages).join(), "take_pages,write_pages")
    disturb()
    const reading = first.call(WASI, "fd_pread", fd, ...first.list([BUFFER, all.length]), 0n, OUT)
    f.equal("read", await lanes.through(reading), 0)
    f.isTrue("the bytes", isSame(first.bytes.slice(BUFFER, BUFFER + all.length), all))
    const outside = first.list([BUFFER, one], [WINDOW_BYTES - 1, other])
    const errno = await lanes.through(first.call(WASI, "fd_write", fd, ...outside, OUT))
    f.equal("a write from behind the window", errno, Errno.FAULT)
    f.equal("the size", lanes.h.look("/open/b").size, all.length)
    f.equal("calls in TypeScript", lanes.missed.join(), "")
    f.isWhole(lanes.h)
  },
  async "a program that ends while its call waits leaves nothing"(f) {
    const { lanes, first, second, reads, writes } = two()
    const { kernel } = lanes.h.world
    const reading = second.read(reads, 100)
    f.equal("a call of the other one", first.now(PROC, "getpid"), first.pid)
    lanes.h.world.signals.kill(second.pid, Signal.KILL)
    const thrown = await lanes.through(reading).catch((error: unknown) => error)
    f.isTrue("the call never returns", thrown === LEAVE)
    f.equal("a kept file", kernel.proc(second.seat.proc.slot, P.Uses), 0)
    f.equal("write", await lanes.through(first.write(writes, counted(5))), 0)
    f.equal("read", await lanes.through(first.read(reads, 100)), 0)
    f.equal("its count", first.out, 5)
    f.isWhole(lanes.h)
  },
  async "a write without a reader"(f) {
    const { lanes, first, second, reads, writes } = two()
    for (const program of [first, second]) program.now(WASI, "fd_close", reads)
    first.now(PROC, "signal", Signal.PIPE, SignalMode.IGNORE)
    f.equal(
      "when the signal is ignored",
      await lanes.through(first.write(writes, counted(5))),
      EPIPE,
    )
    let thrown: unknown
    try {
      await lanes.through(second.write(writes, counted(5)))
    } catch (error) {
      thrown = error
    }
    f.isTrue("the signal ends the program", thrown === LEAVE)
    f.equal("a call of the other one after that", first.now(PROC, "getpid"), first.pid)
    f.isWhole(lanes.h)
  },
  async "a lock on a file is there when its holder lets go"(f) {
    const { lanes, first, second, disturb } = two()
    for (const program of [first, second]) await program.open("/open/b", RIGHT_READ)
    const lock = (program: Behind, how: Flock): number | Promise<number> =>
      program.call(FS, "fd_flock", program.out, how)
    f.equal("the first one", lock(first, Flock.EXCLUSIVE), 0)
    const locking = lock(second, Flock.EXCLUSIVE)
    f.isTrue("the second one waits", typeof locking !== "number")
    await lanes.settle()
    f.equal("unlock", lock(first, Flock.UNLOCK), 0)
    f.equal("the second one", await lanes.through(locking), 0)
    disturb()
    f.equal("calls in TypeScript", lanes.missed.join(), "")
    f.isWhole(lanes.h)
  },
  // It would look as if two programs waited for each other, and the other one would be refused.
  async "a program waits for no lock while its handler runs"(f) {
    const { lanes, first, second } = two()
    for (const program of [first, second]) {
      await program.open("/open/a", RIGHT_READ | RIGHT_WRITE)
      await program.open("/open/b", RIGHT_READ | RIGHT_WRITE)
    }
    const [a, b] = [first.out - 1, first.out]
    const lock = (program: Behind, fd: number, command: Command, mode = LockMode.WRITE) =>
      program.call(FS, "fd_lock", fd, command, mode, Whence.SET, 0n, 0n, OUT)
    f.equal("the first one has a", lock(first, a, Command.SET), 0)
    f.equal("the second one has b", lock(second, b, Command.SET), 0)
    let other: number | Promise<number> = ENOSYS
    first.handle(Signal.HUP, () => {
      other = lock(second, a, Command.SET_WAIT)
    })
    const locking = lock(first, b, Command.SET_WAIT)
    f.isTrue("the first one waits for b", typeof locking !== "number")
    await lanes.settle()
    void second.kill(first.pid, Signal.HUP)
    f.equal("the handler ends that", await lanes.through(locking), EINTR)
    f.isTrue(`the second one waits for a, and got ${String(other)}`, typeof other !== "number")
    f.equal("unlock a", lock(first, a, Command.SET, LockMode.NONE), 0)
    f.equal("the second one", await lanes.through(other), 0)
    f.equal("calls in TypeScript", lanes.missed.join(), "")
    f.isWhole(lanes.h)
  },
}
await chooseCore(process.env.LAB_CORE, coreFile)
await runCases(cases as Readonly<Record<string, Case>>, () => false)
