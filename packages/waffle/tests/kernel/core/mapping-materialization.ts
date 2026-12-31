/** An installed file whose contents are elsewhere when a program first maps it. The guest calls the real bridge, waits as a program
 * does, and gets the bytes through a real buffer. Run it with LAB_CORE=rust and rust-checked, as mapping-admission.ts. */
import { strict as assert } from "node:assert"
import { JS_TAG } from "../../../kernel/abi/gate.ts"
import { SignalInfo } from "../../../kernel/abi/calls.ts"
import { THROWN } from "../../../kernel/abi/module-shape.ts"
import { causeOf, parkPlacement } from "../../../kernel/abi/placement.ts"
import { LEAVE } from "../../../kernel/abi/trap.ts"
import { Access, Signal } from "../../../kernel/abi/wire.ts"
import type { Imports } from "../../../kernel/core/core.ts"
import { Making } from "../../../kernel/core/making.ts"
import {
  MAX_MEMORY_OBJECTS,
  MemoryMap,
  MemoryObjectKind,
  MemoryPart,
} from "../../../kernel/core/regions.ts"
import { FIRST_PROCESS_LOAD } from "../../../kernel/tables/memory.ts"
import { AskField, LoadField, Head } from "../../../kernel/tables/store.ts"
import { MappingCalls, Pages } from "../../../kernel/shared-memory/calls.ts"
import { StoreNotes } from "../../../kernel/shared-memory/exchange/contract.ts"
import { PageTransfer } from "../../../kernel/shared-memory/pages/transfer.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Errno, P } from "../../../kernel/tables/layout.ts"
import type { Question } from "../../../kernel/worker/task/questions.ts"
import { NO_PROGRAM } from "../../../kernel/worker/task/unfinished.ts"
import { endProcess } from "../processes.ts"
import { AT_CWD, newWorker, OTHER } from "../world.ts"
import { coreFile, withTheRest } from "./files.ts"
import { runCases } from "./findings.ts"
import { Image, programOf, standsFor } from "./image.ts"
import {
  BufferAction,
  Guest,
  mapAt,
  NONE,
  Operation,
  OUT,
  PAGE,
  PAGES,
  partAt,
  READ,
  Work,
} from "./mapping-fixture.ts"
import { finish } from "./mapping-pages/file.ts"
import { State } from "./mapping-table.ts"
import { OwnPage } from "./own-page.ts"
import { Asleep } from "./program.ts"
import { secondThread } from "./relatives.ts"
import { chooseCore } from "./version.ts"

const BASE = 2 * PAGE
/** Where a handler maps something while the program's own call waits. */
const [NESTED_BASE, NESTED_OUT] = [15 * PAGE, OUT + 64]
const OUT_WORDS = 5
/** What the guest has where the answer goes. */
const UNTOUCHED = 0xdeadbeef
const NOT_TOLD = Array.from({ length: OUT_WORDS }, () => UNTOUCHED)
const USR1 = 10
/** What a dispatcher says after a handler. */
const RAN = 1

/** More than three steps of a fill in a store as small as the fixture's. */
const LONG = 3 * 16 * 4096 + 100
const LONG_PAGES = Math.ceil(LONG / PAGE)
const SYSTEM = "/open/system"
/** The programs of the system. Nobody has to ask the page for them. */
const PROGRAMS = [programOf(LONG, 3), programOf(LONG, 90)] as const
/** What stands for the contents that only the page has. */
const [FIRST, SECOND] = [50, 51] as const
const PROMISED: Readonly<Record<number, Uint8Array>> = {
  [FIRST]: programOf(LONG, 17),
  [SECOND]: programOf(100, 41),
}
const PATHS = { [FIRST]: "/open/first", [SECOND]: "/open/second" } as const
/** It has one byte, and its contents are here. */
const PLAIN = "/open/b"

const numberOf = ({ source }: Question): number => source![0]! - standsFor(0)[0]!

type Request = Parameters<Guest["request"]>[0]
const attached = { copy: BASE, prot: READ, capacity: PAGE } as const
const long = { ...attached, length: LONG_PAGES * PAGE, capacity: LONG_PAGES * PAGE } as const

/** The bytes of a mapping of so many pages: the contents, and nothing behind their end. */
function padded(contents: Uint8Array, pages: number): Uint8Array {
  const bytes = new Uint8Array(pages * PAGE)
  bytes.set(contents)
  return bytes
}
function isSame(got: Uint8Array, want: Uint8Array, what: string): void {
  assert.equal(Buffer.compare(got, want), 0, what)
}

class LazyGuest extends Guest {
  readonly image = new Image(PROGRAMS)
  readonly questions: Question[] = []
  /** Those that the page hasn't answered. A handler's question comes behind the one of the call that it interrupts. */
  private readonly unanswered: Question[] = []
  /** What the page does when the program sleeps. */
  act: (question: Question) => void = (question) => this.bring(question)
  waits = 0
  /** Another Worker, and the page. */
  readonly own = newWorker(this.world.kernel.memory, this.world.at, OTHER, this.world.tasks)
  readonly thePage = new OwnPage(this.world)
  private readonly mapping = new MappingCalls(this.core)
  private readonly homes = new Map<number, SharedArrayBuffer>()
  override readonly call = this.besideHost()

  constructor() {
    super()
    this.image.giveTo(this.world)
    this.world.files.questions.tell = (question) => {
      this.questions.push(question)
      this.unanswered.push(question)
    }
    this.output.fill(UNTOUCHED)
  }

  /** The bridge with the waits that a program has. */
  private besideHost(): Guest["call"] {
    const { seat, calls } = this.world
    const { kernel, modules } = this.core
    const placement = parkPlacement(calls, () => this.park())
    const waits = this.core.waitsOf(seat, calls, placement, () => assert.fail("nothing is moved"))
    const module = modules.sharedBridge
    const offered = {
      program: { memory: this.memory, pages: () => PAGES },
      kernel,
      host: { ...waits, mapping_work: this.doWork.bind(this) },
      turns: { budget: placement.budget, broken: seat.broken, [THROWN[1]]: JS_TAG },
    } as unknown as Imports
    const { exports } = new WebAssembly.Instance(module, withTheRest(module, offered))
    ;(exports.current as WebAssembly.Global).value = this.caller
    const call = exports["runtime_fs.mmap_shared"] as Guest["call"]
    return (...args) => {
      try {
        return call(...args)
      } catch (error) {
        throw causeOf(seat, error)
      }
    }
  }

  private park(): void {
    const { kernel, calls, seat } = this.world
    this.waits++
    this.act(this.unanswered.at(-1)!)
    if (calls.gone(seat.proc)) return
    if (kernel.proc(seat.proc.slot, P.Wake) === kernel.parkedAt) throw new Asleep("it waits")
  }

  private doWork(caller: number, work: number, first: number, bytes: number): number {
    assert.equal(caller, this.caller)
    this.work.push(work)
    if (work === Work.Sweep) return this.sweep()
    if (work === Work.Prepare) this.prepare(first, bytes)
    else assert.ok(work === Work.Exchange)
    return 0
  }

  /** Each request here is for one part. */
  private prepare(first: number, bytes: number): void {
    const { words, memory } = this
    const row = mapAt(first)
    const part = words[row + MemoryMap.Part]!
    const home = this.homeOf(part, bytes)
    this.withBusy(part, () => {
      const to = words[row + MemoryMap.Address]!
      new Uint8Array(memory.buffer, to, bytes).set(new Uint8Array(home, 0, bytes))
      assert.equal(this.kernel.mapping_fill(this.caller, first), 0)
    })
  }

  private homeOf(part: number, bytes: number): SharedArrayBuffer {
    const row = partAt(part)
    const pieces = this.words[row + MemoryPart.Pieces]!
    assert.equal(pieces * StoreNotes.piece, bytes)
    const known = this.homes.get(part)
    if (known && this.words[row + MemoryPart.State] === State.Full) return known
    const home = new SharedArrayBuffer(bytes + pieces * BigUint64Array.BYTES_PER_ELEMENT)
    this.homes.set(part, home)
    assert.equal(this.buffer(part, BufferAction.Share, this.core.worker), 1)
    assert.equal(this.buffer(part, BufferAction.Ready), 0)
    const { mapping: calls, caller } = this
    const pass = { calls, caller, part, action: Pages.Load, buffer: home }
    const capture = (): never => assert.fail("nothing of this is on a disk")
    finish(new PageTransfer({ ...pass, current: () => home, capture }))
    return home
  }

  /** The program has this file open when the system gets a version of it that only the page has. An `open` after that would wait for
   * the contents itself. */
  promise(number: keyof typeof PATHS): number {
    const path = PATHS[number]
    this.image.install(this.own, path, 0)
    const fd = this.open(path)
    assert.ok(fd >= 0)
    const { length: size } = PROMISED[number]!
    const source = standsFor(number)
    this.own.make([{ kind: Making.LATER, path, mode: 0o755, size, source, isOfImage: true }])
    assert.ok(this.isElsewhere(path))
    return fd
  }

  /** The page puts the contents of this question into their file. */
  bring(question: Question): void {
    const contents = PROMISED[numberOf(question)]!
    assert.equal(this.fills(question.ino, question.source!, contents), 0)
    this.answer(question)
  }

  answer(question: Question, errno = 0): void {
    assert.ok(this.thePage.rust.questions.answer(question, -errno))
    this.unanswered.splice(this.unanswered.indexOf(question), 1)
  }

  /** What stands for the contents that the program has asked for, one after the other. */
  get asked(): number[] {
    return this.questions.map(numberOf)
  }

  /** The page puts all of them there, whatever comes in between. */
  fills(row: number, source: Int32Array, bytes: Uint8Array): number {
    const { rust } = this.thePage
    const part = { row, file: rust.rows.identityOf(row), program: NO_PROGRAM, first: 0 }
    for (;;) {
      const next = rust.sure(rust.fill(part, { source, bytes }))
      if (next <= 0) return next
      part.first = next
    }
  }

  isElsewhere(path: string): boolean {
    return this.thePage.files.isElsewhere(this.world.rowOf(path))
  }

  /** How many parts of files there are. */
  countParts(): number {
    let count = 0
    for (let id = 1; id <= MAX_MEMORY_OBJECTS; id++) {
      const row = partAt(id)
      const isPart = this.words[row + MemoryPart.Kind] === MemoryObjectKind.Part
      if (isPart && this.words[row + MemoryPart.State] !== State.Leaving) count++
    }
    return count
  }

  /** The program has these bytes at `at`, and was told so. */
  holds(contents: Uint8Array, pages: number, at = BASE, out = OUT): void {
    const told = new Uint32Array(this.memory.buffer, out, OUT_WORDS)
    assert.deepEqual(Array.from(told), [pages * PAGE, 0, at, 0, 0])
    const bytes = new Uint8Array(this.memory.buffer, at, pages * PAGE)
    isSame(bytes, padded(contents, pages), "the mapped bytes")
  }

  /** A call that failed has told the program nothing and left no mapping. */
  hasNothing(): void {
    assert.deepEqual(Array.from(this.output), NOT_TOLD)
    assert.equal(this.first, 0)
    assert.equal(this.countParts(), 0)
    assert.deepEqual(this.work, [])
    const copy = new Uint8Array(this.memory.buffer, BASE, PAGE)
    assert.ok(copy.every((byte) => byte === 0))
  }

  /** The call is over: nobody has the lock, and the thread keeps no file and no question. */
  isOver(): void {
    const { kernel, seat, store, words, at } = this.world
    const { slot } = seat.proc
    const question = at.base + Head.LOADS + (FIRST_PROCESS_LOAD + slot) * LoadField.WORDS
    assert.equal(store[Head.LOCK], 0)
    assert.equal(words[question + AskField.STATE], 0)
    assert.equal(kernel.proc(slot, P.Uses), 0)
    assert.equal(kernel.proc(slot, P.UsesToo), 0)
  }

  /** Another thread of the program closes this descriptor and opens `path`, which gets its number. */
  reuses(fd: number, path: string, access: number = Access.READ): void {
    const { by } = this.own
    const { proc } = this.world.seat
    assert.equal(by.close(proc, fd), 0)
    assert.equal(by.open(proc, AT_CWD, path, true, 0, access, 0, 0), fd)
  }
}

function installed(): readonly [g: LazyGuest, fd: number] {
  const g = new LazyGuest()
  g.image.install(g.own, SYSTEM, 0)
  const fd = g.open(SYSTEM)
  assert.ok(fd >= 0)
  return [g, fd]
}
function promised(): readonly [g: LazyGuest, fd: number] {
  const g = new LazyGuest()
  return [g, g.promise(FIRST)]
}

function systemProgram(): void {
  const [g, fd] = installed()
  assert.ok(g.isElsewhere(SYSTEM))
  const { length } = long
  assert.equal(g.request({ fd, length, prot: READ }), 0)
  assert.deepEqual(Array.from(g.output), [length, 0, 0, 0, 0])
  assert.ok(g.image.shown >= 3, `${g.image.shown} steps`)
  assert.equal(g.isElsewhere(SYSTEM), false)
  const { shown } = g.image
  assert.equal(g.request({ ...long, fd }), 0)
  g.holds(PROGRAMS[0], LONG_PAGES)
  assert.equal(g.image.shown, shown)
  assert.deepEqual([g.waits, g.asked], [0, []])
  const old = { fd: NONE, old: BASE, oldLength: length }
  assert.equal(g.request({ ...old, op: Operation.Protect, length }), Errno.ACCES)
  g.release(BASE, length)
  assert.equal(g.first, 0)
  assert.equal(g.countParts(), 0)
  g.isOver()
}

function pageAnswers(): void {
  const [g, fd] = promised()
  assert.equal(g.request({ ...long, fd }), 0)
  g.holds(PROMISED[FIRST]!, LONG_PAGES)
  assert.deepEqual([g.waits, g.asked], [1, [FIRST]])
  assert.deepEqual(g.work, [Work.Prepare])
  g.release(BASE, long.length)
  assert.equal(g.request({ fd, length: PAGE, offset: BigInt(PAGE), prot: READ }), 0)
  assert.equal(g.waits, 1)
  g.isOver()
}

function closedMeanwhile(): void {
  const [g, fd] = promised()
  secondThread(new Hand(false).with(g.world))
  g.act = (question) => {
    assert.equal(g.own.by.close(g.world.seat.proc, fd), 0)
    g.bring(question)
  }
  assert.equal(g.request({ ...long, fd }), Errno.BADF)
  g.hasNothing()
  g.isOver()
  // The contents were for the file and not for the descriptor.
  const again = g.open(PATHS[FIRST])
  g.output.fill(UNTOUCHED)
  assert.equal(g.request({ ...long, fd: again }), 0)
  g.holds(PROMISED[FIRST]!, LONG_PAGES)
  assert.equal(g.waits, 1)
}

function reusedMeanwhile(): void {
  const [g, fd] = promised()
  secondThread(new Hand(false).with(g.world))
  g.act = (question) => {
    g.reuses(fd, PLAIN)
    g.bring(question)
  }
  assert.equal(g.request({ ...attached, fd }), 0)
  g.holds(Uint8Array.of(1), 1)
  assert.equal(g.waits, 1)
  g.isOver()
}

/** What the first descriptor was allowed to do says nothing about the next file at its number. */
function reusedWithoutRight(): void {
  const [g, fd] = promised()
  g.act = (question) => {
    g.reuses(fd, PLAIN, Access.WRITE)
    g.bring(question)
  }
  assert.equal(g.request({ ...attached, fd }), Errno.ACCES)
  g.hasNothing()
  g.isOver()
}

/** An answer about one file is none about the other one, which has a question of its own. */
function reusedByLazy(): void {
  const [g, fd] = promised()
  const other = g.promise(SECOND)
  g.act = (question) => {
    if (g.waits > 1) return g.bring(question)
    assert.equal(g.own.by.dup(g.world.seat.proc, other, fd, true, false), fd)
    g.answer(question, Errno.IO)
  }
  assert.equal(g.request({ ...attached, fd }), 0)
  g.holds(PROMISED[SECOND]!, 1)
  assert.deepEqual(g.asked, [FIRST, SECOND])
  assert.ok(g.isElsewhere(PATHS[FIRST]))
  g.isOver()
}

function failedPage(): void {
  const [g, fd] = promised()
  for (const errno of [Errno.IO, Errno.NOSPC]) {
    g.act = (question) => g.answer(question, errno)
    for (const request of [
      { fd, prot: READ },
      { ...long, fd },
    ] satisfies Request[]) {
      assert.equal(g.request(request), errno)
      g.hasNothing()
      g.isOver()
    }
  }
  assert.ok(g.isElsewhere(PATHS[FIRST]))
  assert.equal(g.waits, 4)
  // The next call asks anew.
  g.act = (question) => g.bring(question)
  assert.equal(g.request({ ...long, fd }), 0)
  g.holds(PROMISED[FIRST]!, LONG_PAGES)
  assert.equal(g.waits, 5)
  g.isOver()
}

/** A handler runs while the program waits, and maps another file that has to be brought. It uses the same stage and the same row. */
function interruptedByHandler(): void {
  const [g, fd] = promised()
  const other = g.promise(SECOND)
  const { calls } = g.own
  const { seat } = g.world
  g.world.signals.handle(seat.proc.slot, USR1)
  let handled = 0
  seat.dispatch = () => {
    if (calls.claim(seat.proc, new SignalInfo()) !== USR1) return 0
    handled++
    const nested = { ...attached, copy: NESTED_BASE, fd: other, out: NESTED_OUT }
    assert.equal(g.request(nested), 0)
    g.holds(PROMISED[SECOND]!, 1, NESTED_BASE, NESTED_OUT)
    assert.deepEqual(Array.from(g.output), NOT_TOLD)
    return RAN
  }
  g.act = (question) => {
    if (g.waits === 1) return void g.own.signals.kill(seat.proc.pid, USR1)
    g.bring(question)
  }
  assert.equal(g.request({ ...long, fd }), 0)
  assert.equal(handled, 1)
  g.holds(PROMISED[FIRST]!, LONG_PAGES)
  g.holds(PROMISED[SECOND]!, 1, NESTED_BASE, NESTED_OUT)
  assert.deepEqual(new Set(g.asked), new Set([FIRST, SECOND]))
  g.isOver()
}

function endedMeanwhile(): void {
  const [g, fd] = promised()
  const { kernel, seat } = g.world
  // The other Worker signals the waiting process. Its own Worker ends it only after the guest unwinds.
  g.act = () => void g.own.signals.kill(seat.proc.pid, Signal.KILL)
  assert.throws(
    () => g.request({ ...long, fd }),
    (error: unknown) => error === LEAVE,
  )
  assert.ok(g.world.calls.gone(seat.proc))
  assert.equal(g.waits, 1)
  endProcess(kernel, seat.proc.slot, 0)
  assert.deepEqual(Array.from(g.output), NOT_TOLD)
  assert.deepEqual(g.work, [])
  assert.equal(g.countParts(), 0)
  assert.equal(g.world.store[Head.LOCK], 0)
  assert.ok(g.isElsewhere(PATHS[FIRST]))
}

/** The system gets another version of the program when a part of the old one is in the file. */
function replacedMeanwhile(): void {
  const [g, fd] = installed()
  const { image } = g
  image.meanwhile = () => {
    image.meanwhile = () => image.install(g.own, SYSTEM, 1)
  }
  assert.equal(g.request({ ...long, fd }), 0)
  g.holds(PROGRAMS[1], LONG_PAGES)
  assert.equal(g.isElsewhere(SYSTEM), false)
  g.isOver()
}

/** The old version is back, but the part of it that was in the file is not. */
function restoredMeanwhile(): void {
  const [g, fd] = installed()
  const { image, own } = g
  image.meanwhile = () => {
    image.meanwhile = () => {
      image.install(own, SYSTEM, 1)
      image.install(own, SYSTEM, 0)
    }
  }
  assert.equal(g.request({ ...long, fd }), 0)
  g.holds(PROGRAMS[0], LONG_PAGES)
  g.isOver()
}

/** Somebody else is faster with the same file. */
function filledMeanwhile(): void {
  const [g, fd] = installed()
  const { image } = g
  const row = g.world.rowOf(SYSTEM)
  image.meanwhile = () => {
    image.meanwhile = () =>
      assert.equal(g.fills(row, standsFor(0), PROGRAMS[0]), 0)
  }
  assert.equal(g.request({ ...long, fd }), 0)
  g.holds(PROGRAMS[0], LONG_PAGES)
  assert.equal(image.shown, 2)
  g.isOver()
}

/** The size was told for one version, and the mapping is attached to the next one. */
function renewedBeforeAttach(): void {
  const [g, fd] = installed()
  assert.equal(g.request({ fd, length: long.length, prot: READ }), 0)
  g.image.install(g.own, SYSTEM, 1)
  assert.ok(g.isElsewhere(SYSTEM))
  assert.equal(g.first, 0)
  assert.equal(g.request({ ...long, fd }), 0)
  g.holds(PROGRAMS[1], LONG_PAGES)
  g.isOver()
}

/** A fill is cut off after its first step. Nobody sees that part, and the next call begins anew. */
function cutOff(): void {
  const [g, fd] = installed()
  const { image } = g
  image.meanwhile = () => {
    image.meanwhile = () => {
      throw new Error("cut off")
    }
  }
  assert.throws(() => g.request({ ...long, fd }), /cut off/)
  g.core.abandon()
  g.hasNothing()
  assert.ok(g.isElsewhere(SYSTEM))
  assert.equal(g.request({ ...long, fd }), 0)
  g.holds(PROGRAMS[0], LONG_PAGES)
  g.isOver()
}

await chooseCore(process.env.LAB_CORE, coreFile)
await runCases(
  {
    systemProgram,
    pageAnswers,
    closedMeanwhile,
    reusedMeanwhile,
    reusedWithoutRight,
    reusedByLazy,
    failedPage,
    interruptedByHandler,
    endedMeanwhile,
    replacedMeanwhile,
    restoredMeanwhile,
    filledMeanwhile,
    renewedBeforeAttach,
    cutOff,
  },
  () => false,
)
