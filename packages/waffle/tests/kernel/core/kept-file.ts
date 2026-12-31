/**
 * Runs calls that take several steps, with a signal between two of these. Its handler puts another file at the descriptor of the call,
 * or cuts another one. Every step has to stay in the file that the call began with. The handler runs when the call is over.
 */
import { Open, Signal, SignalMode, Whence } from "../../../kernel/abi/wire.ts"
import { LEAVE } from "../../../kernel/abi/trap.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import { Errno, F, P, THREAD_OVER } from "../../../kernel/tables/layout.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import { Head } from "../../../kernel/tables/store.ts"
import { stopClock } from "../world.ts"
import { Core, coreNamed } from "./builds.ts"
import { TimedCore } from "./checked.ts"
import { Cold, MOST_PARKS } from "./cold.ts"
import { coreFile } from "./files.ts"
import { type Cases, type Findings, runCases } from "./findings.ts"
import { BUFFER, OUT, Program } from "./program.ts"
import { makeFarApart, open, resize, truncate } from "./programs.ts"
import { childOf, secondThread } from "./relatives.ts"
import { chooseCore } from "./version.ts"

const [LONG, OTHER] = ["/open/long", "/open/other"]
const WORDS = 600_000
const BYTES = WORDS * Uint32Array.BYTES_PER_ELEMENT
const WASM_PAGE = 65_536
/** So few that a long call waits for room several times. */
const FEW_PAGES = 128
/** What a program's dispatcher answers after a handler. */
const RAN = 1

/** The other file is shorter than what one step moves, or so long that no step changes its size. */
const OTHER_BYTES = [100, 2 * BYTES] as const
/** Before the first step has moved anything, and after some have. */
const WAITS = [1, 3] as const

const moves = {
  write: (program: Program, fd: number) => program.write(fd),
  pwrite: (program: Program, fd: number) => program.writeAt(fd, 0),
  read: (program: Program, fd: number) => program.read(fd),
  pread: (program: Program, fd: number) => program.readAt(fd, 0),
} as const

/** The same in a program whose stack is put aside while it waits. */
const promisedMoves = {
  write: (program: Program, fd: number) => program.promised("fd_write", fd),
  read: (program: Program, fd: number) => program.promised("fd_read", fd),
} as const
type Move = (program: Program, fd: number) => number | undefined | Promise<number>
interface Moving {
  readonly isRead: boolean
  readonly isThreaded: boolean
  readonly isPromised: boolean
}

const make = ({ h }: Cold, path: string): number => open(h, path, Open.CREAT)
const numbersOf = (program: Program): Uint32Array =>
  new Uint32Array(program.bytes.buffer, BUFFER, WORDS)
const isCounted = (numbers: Uint32Array): boolean => numbers.every((each, i) => each === i)

/** From now on `handler` runs for each SIGINT that the program takes. The answer tells how often it did. */
function handles({ h }: Cold, program: Program, handler: () => void): () => number {
  const { by, signals } = h.world
  const task = program.by ?? h.task
  let ran = 0
  by.setSignal(task, Signal.INT, SignalMode.HANDLE)
  program.place.seat.dispatch = () => {
    if (signals.claimSignal(task.slot) !== Signal.INT) return 0
    ran++
    handler()
    return RAN
  }
  return () => ran
}
/** Whether a file has these numbers at its start, or nothing but zeros. */
function holds(cold: Cold, path: string, bytes: number, isRight: (all: Uint32Array) => boolean) {
  const program = new Program(cold.h, Math.ceil((BUFFER + BYTES) / WASM_PAGE))
  program.onPark = () => cold.serve()
  program.list([BUFFER, bytes])
  const fd = cold.try((h) => open(h, path))
  return program.readAt(fd, 0) === 0 && program.moved === bytes && isRight(numbersOf(program))
}

async function movesOn(f: Findings, move: Move, how: Moving, size: number): Promise<void> {
  const { isRead, isThreaded, isPromised } = how
  for (const at of WAITS) {
    const what = `wait ${at}, the other file has ${size} bytes`
    const cold = new Cold(f, { pages: FEW_PAGES })
    const { h } = cold
    const { by, kernel, signals } = h.world
    const other = cold.try(() => make(cold, OTHER))
    cold.gives(`${what}: the other file`, () => resize(h, other, size), 0)
    const fd = cold.try(() => make(cold, LONG))
    if (isThreaded) secondThread(h)
    const program = new Program(h, Math.ceil((BUFFER + BYTES) / WASM_PAGE), undefined, isPromised)
    const numbers = numbersOf(program)
    for (let i = 0; i < WORDS; i++) numbers[i] = i
    program.list([BUFFER, BYTES])
    program.onPark = () => cold.serve()
    if (isRead) {
      const written = isPromised ? await program.promised("fd_write", fd) : program.writeAt(fd, 0)
      f.equal(`${what}: the bytes to read`, written, 0)
      h.world.by.seek(h.task, fd, 0, Whence.SET)
      numbers.fill(0)
      cold.near.forget()
    }
    const ran = handles(cold, program, () => {
      f.isTrue(
        `${what}: the handler runs before the call is over`,
        program.view.getUint32(OUT, true) === BYTES,
      )
      f.equal(`${what}: dup2`, by.dup(h.task, other, fd, true, false), fd)
    })
    let waits = 0
    program.onPark = () => {
      if (++waits > MOST_PARKS) throw new Error("it asks for ever")
      if (waits === at) signals.kill(h.task.pid, Signal.INT)
      cold.serve()
    }
    f.equal(`${what}: errno`, await move(program, fd), 0)
    f.equal(`${what}: how many bytes`, program.moved, BYTES)
    f.isTrue(`${what}: it waited only ${waits} times`, waits > at)
    f.equal(`${what}: handlers that ran`, ran(), 1)
    f.equal(`${what}: a file that the thread keeps`, kernel.proc(h.task.slot, P.Uses), 0)
    if (isRead) f.isTrue(`${what}: other bytes were read`, isCounted(numbers))
    program.onPark = () => cold.serve()
    f.equal(`${what}: the size`, cold.look(LONG).size, BYTES)
    f.isTrue(`${what}: the file has other bytes`, holds(cold, LONG, BYTES, isCounted))
    f.equal(`${what}: the size of the other file`, cold.look(OTHER).size, size)
    const isEmpty = holds(cold, OTHER, Math.min(size, BYTES), (all) => all.every((each) => !each))
    f.isTrue(`${what}: the other file has changed`, isEmpty)
    f.isWhole(h)
  }
}

/** What ends a program that waits for a disk which never answers. */
const ENDS = { "SIGKILL ends it": Signal.KILL, "SIGTERM without a handler ends it": Signal.TERM }
const THIRD = 3
/** A save or two that were asked for before the disk was full, and the one that says so. */
const FEW_WAITS = 3
/**
 * A long write whose disk says nothing from the first wait on. A signal with a handler comes at each wait, and `act` runs at the third.
 * The process isn't number 1, which a signal can't end.
 */
function waitsForNothing(f: Findings, act: (cold: Cold, writer: Task) => void) {
  const cold = new Cold(f, { pages: FEW_PAGES })
  const { h } = cold
  const fd = cold.try(() => make(cold, LONG))
  const program = new Program(h, Math.ceil((BUFFER + BYTES) / WASM_PAGE))
  const writer = childOf(h, h.task)
  program.by = writer
  program.list([BUFFER, BYTES])
  const ran = handles(cold, program, () => {})
  let waits = 0
  program.onPark = () => {
    waits++
    if (waits > THIRD) throw new Error("it waits on")
    if (waits === THIRD) act(cold, writer)
    else h.world.signals.kill(writer.pid, Signal.INT)
  }
  return { cold, program, fd, ran, writer, waits: () => waits }
}
function endsThere(f: Findings, signal: Signal): void {
  const { cold, program, fd, ran, writer, waits } = waitsForNothing(f, ({ h }, { pid }) =>
    h.world.signals.kill(pid, signal),
  )
  let end: unknown
  try {
    program.write(fd)
  } catch (error) {
    end = error
  }
  f.isTrue(`the program goes on: ${String(end)}`, end === LEAVE)
  f.equal("waits", waits(), THIRD)
  f.equal("handlers that ran", ran(), 0)
  f.equal("what ends it", cold.h.world.kernel.proc(writer.slot, P.Kill), signal)
}
/** The page finds out that the Worker of the disk is gone, and wakes whoever waits for that. */
function losesTheDisk(f: Findings): void {
  const { cold, program, fd, ran, writer, waits } = waitsForNothing(f, (cold) => cold.lose())
  const errno = program.write(fd)
  const { moved = 0 } = program
  f.isTrue(`errno ${errno} and ${moved} bytes`, errno === Errno.IO || (moved > 0 && moved < BYTES))
  f.equal("waits", waits(), THIRD)
  f.equal("handlers that ran", ran(), 1)
  f.equal("a file that it keeps", cold.h.world.kernel.proc(writer.slot, P.Uses), 0)
}

/** The writer is one of two threads, so it holds the file while it waits. A signal ends both, and then nobody holds it. */
function letsGoAtItsEnd(f: Findings): void {
  const { cold, program, fd, writer } = waitsForNothing(f, ({ h }, { pid, slot }) => {
    const { kernel } = h.world
    f.equal("the file that the writer holds", kernel.proc(slot, P.Uses) - 1, kernel.file(slot, fd))
    f.equal("who has it open", refs(), before + 1)
    h.world.signals.kill(pid, Signal.KILL)
  })
  const { kernel } = cold.h.world
  const sibling = secondThread(cold.h, writer)
  const file = kernel.file(writer.slot, fd)
  const refs = (): number => kernel.fileWord(file, F.Refs)
  const before = refs()
  let end: unknown
  try {
    program.write(fd)
  } catch (error) {
    end = error
  }
  f.isTrue(`the program goes on: ${String(end)}`, end === LEAVE)
  const core = kernel.core as RustCore
  core.end(writer.slot, THREAD_OVER)
  f.equal("a file that the writer still holds", kernel.proc(writer.slot, P.Uses), 0)
  f.equal("who has it open after the thread", refs(), before)
  core.end(sibling.slot, THREAD_OVER)
  // The program that the writer comes from has it open too.
  f.equal("who has it open after the process", refs(), before - 1)
  f.isWhole(cold.h)
}

/**
 * The disk is full from the third wait on and stays so. No handler can end that wait, so it has to end by itself: each one is for a single
 * save, and one that fails ends the call. `isBusy`: somebody else changes something all the time, so each time it is worth another look.
 */
function endsOnAFullDisk(f: Findings, isBusy: boolean): void {
  const cold = new Cold(f, { pages: FEW_PAGES })
  const { h, file, words } = cold
  const fd = cold.try(() => make(cold, LONG))
  const program = new Program(h, Math.ceil((BUFFER + BYTES) / WASM_PAGE))
  program.list([BUFFER, BYTES])
  const ran = handles(cold, program, () => {})
  let waits = 0
  program.onPark = () => {
    if (++waits > MOST_PARKS) throw new Error("it asks for ever")
    if (waits === THIRD) {
      file.isDiskFull = true
      h.world.signals.kill(h.task.pid, Signal.INT)
    }
    if (isBusy) words[Head.CHANGES]!++
    cold.serve()
  }
  const errno = program.write(fd)
  const { moved = 0 } = program
  f.isTrue(`errno ${errno} and ${moved} bytes`, errno === 0 && moved > 0 && moved < BYTES)
  f.isTrue(`it waited ${waits - THIRD} times on the full disk`, waits - THIRD <= FEW_WAITS)
  f.equal("handlers that ran", ran(), 1)
  f.equal("the size", h.look(LONG).size, moved)
  f.equal("the next write", program.write(fd), Errno.NOSPC)
  f.equal("a file that it keeps", h.world.kernel.proc(h.task.slot, P.Uses), 0)
  f.isWhole(h)
}

/** What each cut leaves of the file. */
const LEFT = { ftruncate: 1, truncate: 1, "open with O_TRUNC": 0 } as const
const cuts: Readonly<
  Record<keyof typeof LEFT, (program: Program, fd: number) => number | undefined>
> = {
  ftruncate: (program, fd) => program.resize(fd, LEFT.ftruncate),
  truncate: (program) => program.truncate(LONG, LEFT.truncate),
  "open with O_TRUNC": (program) => program.open(LONG, undefined, 0, Open.TRUNC),
}
/** Other than what is left of the first one. */
const OTHERS_LEFT = 2
type Files = { readonly cold: Cold; readonly fd: number; readonly other: number }
/** What the handler does, and the size that the other file has then. */
const meanwhile: Readonly<Record<string, (files: Files) => boolean>> = {
  "dup2 of another file": ({ cold: { h }, fd, other }) =>
    h.world.by.dup(h.task, other, fd, true, false) === fd,
  "truncate of another file": ({ cold }) => cold.try((h) => truncate(h, OTHER, OTHERS_LEFT)) === 0,
  "ftruncate of another file": ({ cold, other }) =>
    cold.try((h) => resize(h, other, OTHERS_LEFT)) === 0,
}

/** The signal comes just before the step with the number `at`. The answer tells whether there was such a step. */
function isCutOn(
  f: Findings,
  name: keyof typeof cuts,
  isThreaded: boolean,
  [act, does]: [string, (files: Files) => boolean],
  at: number,
): boolean {
  const what = `${act} before step ${at}`
  const cold = new Cold(f)
  const { h } = cold
  const { kernel, signals } = h.world
  const { core } = kernel
  if (!(core instanceof TimedCore)) throw new Error("no clock for the cut")
  for (const path of [LONG, OTHER]) cold.try(() => (makeFarApart(h, path), 0))
  const [fd, other] = [LONG, OTHER].map((path) => cold.try(() => make(cold, path))) as [
    number,
    number,
  ]
  const before = cold.look(OTHER).size
  if (isThreaded) secondThread(h)
  const program = new Program(h)
  program.onPark = () => cold.serve()
  // It looks at the clock, and with that at whoever else wants to run, between any two steps.
  program.budget.value = 1
  const ran = handles(cold, program, () => {
    core.beforeTime = undefined
    f.equal(`${what}: the size when the handler runs`, cold.look(LONG).size, LEFT[name])
    f.isTrue(`${what}: the handler's call`, does({ cold, fd, other }))
  })
  let steps = 0
  core.beforeTime = () => {
    if (++steps === at) signals.kill(h.task.pid, Signal.INT)
  }
  f.equal(`${what}: errno`, cuts[name](program, fd), 0)
  core.beforeTime = undefined
  if (ran() === 0) return false
  f.equal(`${what}: handlers that ran`, ran(), 1)
  f.equal(`${what}: the size`, cold.look(LONG).size, LEFT[name])
  const wanted = act.startsWith("dup2") ? before : OTHERS_LEFT
  f.equal(`${what}: the size of the other file`, cold.look(OTHER).size, wanted)
  f.equal(`${what}: a file that is still being cut`, kernel.proc(h.task.slot, P.Cuts), 0)
  f.equal(`${what}: a file that the thread keeps`, kernel.proc(h.task.slot, P.Uses), 0)
  f.isWhole(h)
  return true
}
function cutsOn(f: Findings, name: keyof typeof cuts, isThreaded: boolean): void {
  for (const act of Object.entries(meanwhile)) {
    let at = 1
    while (isCutOn(f, name, isThreaded, act, at)) at++
    f.isTrue(`${act[0]}: only ${at - 1} steps`, at > 2)
  }
}

/** The cases of one call, with another file that is short and with one that is long. */
function movingCases(name: string, move: Move, isThreaded: boolean, isPromised: boolean): Cases {
  const who = isThreaded ? "one of two threads" : "a program"
  const where = isPromised ? " whose stack is put aside" : ""
  const how = { isRead: name.includes("read"), isThreaded, isPromised }
  const all = OTHER_BYTES.map((size) => [
    `a long ${name} of ${who}${where} stays in its file, and the other has ${size} bytes`,
    (f: Findings) => movesOn(f, move, how, size),
  ])
  return Object.fromEntries(all)
}
const moving = [false, true].flatMap((isPromised) =>
  Object.entries<Move>(isPromised ? promisedMoves : moves).flatMap(([name, move]) =>
    [false, true].map((isThreaded) => movingCases(name, move, isThreaded, isPromised)),
  ),
)
const cutting = (Object.keys(cuts) as (keyof typeof cuts)[]).flatMap((name) =>
  [false, true].map((isThreaded) => {
    const who = isThreaded ? "one of two threads" : "a program"
    return {
      [`a long ${name} of ${who} stays in its file`]: (f: Findings) => cutsOn(f, name, isThreaded),
    }
  }),
)
const cases: Cases = {
  ...Object.assign({}, ...moving, ...cutting),
  ...Object.fromEntries(
    Object.entries(ENDS).map(([what, signal]) => [
      `a long write waits for a disk that never answers, and ${what}`,
      (f: Findings) => endsThere(f, signal),
    ]),
  ),
  "a long write waits for a disk that is lost, and its handler runs": losesTheDisk,
  "a writer of two threads that is ended while it waits lets go of its file": letsGoAtItsEnd,
  "a long write on a disk that gets full ends by itself, and its handler runs": (f) =>
    endsOnAFullDisk(f, false),
  "a long write on a disk that gets full ends by itself while others change files": (f) =>
    endsOnAFullDisk(f, true),
}

const chosen = coreNamed(process.env.LAB_CORE)
stopClock()
await chooseCore(chosen, coreFile)
// The core in TypeScript looks at the descriptor again after each wait, and ends the call when another file is there.
await runCases(cases, () => chosen === Core.TYPESCRIPT)
