/** A guest maps a file in the memory of its group while a lost member may still write there. It calls the real bridge and waits as a
 * program does. LAB_CORE=rust or rust-checked, as mapping-materialization.ts. */
import { strict as assert } from "node:assert"
import { SignalInfo } from "../../../kernel/abi/calls.ts"
import { JS_TAG } from "../../../kernel/abi/gate.ts"
import { THROWN } from "../../../kernel/abi/module-shape.ts"
import { causeOf, parkPlacement } from "../../../kernel/abi/placement.ts"
import { LEAVE } from "../../../kernel/abi/trap.ts"
import type { Imports } from "../../../kernel/core/core.ts"
import { SpawnHow } from "../../../kernel/core/shared-numbers.ts"
import { Errno, P, PAGE_OWNER, Signal } from "../../../kernel/tables/layout.ts"
import { Disposition } from "../../../kernel/tables/process.ts"
import { Head } from "../../../kernel/tables/store.ts"
import { setProcessWord } from "../processes.ts"
import { answering, newWorker } from "../world.ts"
import { coreFile, withTheRest } from "./files.ts"
import { runCases } from "./findings.ts"
import { Guest, OUT, PAGE, PAGES } from "./mapping-fixture.ts"
import { type GroupCalls, halvesOf, MEMBERS, NOW, ROWS } from "./memory-groups/workers.ts"
import { Asleep } from "./program.ts"
import { chooseCore, tablesWith } from "./version.ts"

const BASE = 2 * PAGE
const OUT_WORDS = 5
/** What the guest has where the answer goes. */
const UNTOUCHED = 0xdeadbeef
const NOT_TOLD = Array.from({ length: OUT_WORDS }, () => UNTOUCHED)
const SIZE = [PAGE, 0, 0, 0, 0]
const USR1 = 10
/** What a dispatcher says after a handler, and that the handler has SA_RESTART. */
const [RAN, RESTARTS] = [1, 2] as const
const attached = { copy: BASE, twin: BASE + PAGE, capacity: PAGE } as const

type Calls = GroupCalls & Pick<Guest["kernel"], "mapping_begin">

/** The other member is over, and its runner goes on until `runnerGone`. */
class Member extends Guest {
  /** What happens while the program sleeps. */
  act: () => void = () => this.runnerGone()
  waits = 0
  begins = 0
  override readonly call = this.besideHost()
  private readonly thePage = newWorker(
    this.world.kernel.memory,
    this.world.at,
    PAGE_OWNER,
    this.world.tasks,
  )
  private readonly runner: number

  constructor() {
    super()
    const { slot } = this.world.seat.proc
    const calls = this.kernel as unknown as Calls
    // Its program is its own, as after `exec`.
    setProcessWord(this.world.kernel, slot, P.Executed, 1)
    assert.equal(calls.open_group(this.caller), 0)
    const other = calls.spawn_child(this.caller, NOW, SpawnHow.SHARES_MEMORY, 0, 0, 0)
    assert.ok(other > 0)
    const its = this.core.caller(other)
    this.runner = halvesOf(calls.new_runner(its))[1]
    assert.ok(calls.place_pages(its, this.runner, 1) > 0)
    assert.equal(calls.end(its, 0, NOW), 0)
    this.output.fill(UNTOUCHED)
  }

  runnerGone(): void {
    const { core } = this.thePage.kernel
    const calls = core!.kernel as unknown as GroupCalls
    const caller = this.thePage.kernel.core!.caller(0)
    assert.equal(calls.runner_gone(caller, this.runner, NOW), 0)
  }

  /** The bridge with the waits that a program has. */
  private besideHost(): Guest["call"] {
    const { seat, calls } = this.world
    const { kernel, modules } = this.core
    const placement = parkPlacement(calls, () => this.park())
    const waits = this.core.waitsOf(seat, calls, placement, () => assert.fail("nothing is moved"))
    const module = modules.sharedBridge
    const begin = kernel.mapping_begin as (...args: unknown[]) => unknown
    const counted = (...args: unknown[]): unknown => {
      this.begins++
      return begin(...args)
    }
    const offered = {
      program: { memory: this.memory, pages: () => PAGES },
      kernel: { ...kernel, mapping_begin: counted },
      host: { ...waits, mapping_work: () => assert.fail("nothing is mapped here") },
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
    const { kernel, calls, seat, store } = this.world
    this.waits++
    // Whoever waits holds nothing.
    assert.equal(store[Head.LOCK], 0)
    assert.equal(kernel.proc(seat.proc.slot, P.Uses), 0)
    assert.equal(this.first, 0)
    this.act()
    if (calls.gone(seat.proc)) return
    if (kernel.proc(seat.proc.slot, P.Wake) === kernel.parkedAt) throw new Asleep("it waits")
  }

  handles(signal: number, restarts: boolean): () => number {
    const { kernel, calls, seat } = this.world
    let handled = 0
    assert.equal(kernel.dispose(seat.proc.slot, signal, Disposition.Handle, false), 0)
    seat.dispatch = () => {
      if (calls.claim(seat.proc, new SignalInfo()) !== signal) return 0
      handled++
      return restarts ? RAN | RESTARTS : RAN
    }
    return () => handled
  }

  signal(signal: number): void {
    this.thePage.kernel.kill(this.world.seat.proc.pid, signal)
  }

  told(...words: readonly number[]): void {
    assert.deepEqual(Array.from(new Uint32Array(this.memory.buffer, OUT, OUT_WORDS)), words)
  }
}

/** Only the question for the size waits, and then it is asked anew. */
function waitsForTheRunner(): void {
  const g = new Member()
  assert.equal(g.request(), 0)
  g.told(...SIZE)
  assert.deepEqual([g.waits, g.begins], [1, 2])
  assert.equal(g.request(), 0)
  assert.deepEqual([g.waits, g.begins], [1, 3])
}

/** It has a place from an older answer, so the guest begins with the size again. */
function attachDoesNotWait(): void {
  const g = new Member()
  assert.equal(g.request(attached), Errno.AGAIN)
  g.told(...NOT_TOLD)
  assert.deepEqual([g.waits, g.begins, g.first], [0, 1, 0])
}

/** A wrong request hears so at once. */
function wrongDoesNotWait(): void {
  const g = new Member()
  assert.equal(g.request({ fd: 77 }), Errno.BADF)
  assert.equal(g.request({ offset: 1n }), Errno.INVAL)
  assert.deepEqual([g.waits, g.begins], [0, 2])
}

/** Somebody wakes it for another reason. It looks once and sleeps again, without another request. */
function wokenInVain(): void {
  const g = new Member()
  const { kernel, seat } = g.world
  g.act = () => {
    if (g.waits < 3) return kernel.wakeProcess(seat.proc.slot)
    g.runnerGone()
  }
  assert.equal(g.request(), 0)
  g.told(...SIZE)
  assert.deepEqual([g.waits, g.begins], [3, 2])
}

function neverWoken(): void {
  const g = new Member()
  g.act = () => {}
  assert.throws(() => g.request(), Asleep)
  assert.equal(g.waits, 1)
}

function handlerRestarts(): void {
  const g = new Member()
  const handled = g.handles(USR1, true)
  g.act = () => {
    if (g.waits === 1) return g.signal(USR1)
    g.runnerGone()
  }
  assert.equal(g.request(), 0)
  assert.equal(handled(), 1)
  g.told(...SIZE)
  assert.equal(g.waits, 2)
}

function handlerEnds(): void {
  const g = new Member()
  const handled = g.handles(USR1, false)
  g.act = () => g.signal(USR1)
  assert.equal(g.request(), Errno.INTR)
  assert.equal(handled(), 1)
  g.told(...NOT_TOLD)
  assert.deepEqual([g.waits, g.begins, g.first], [1, 1, 0])
}

function killed(): void {
  const g = new Member()
  const { seat, calls, store } = g.world
  g.act = () => g.signal(Signal.KILL)
  assert.throws(
    () => g.request(),
    (error: unknown) => error === LEAVE,
  )
  assert.ok(calls.gone(seat.proc))
  g.told(...NOT_TOLD)
  assert.equal(g.begins, 1)
  assert.equal(store[Head.LOCK], 0)
}

await chooseCore(process.env.LAB_CORE, coreFile)
answering.tables = (at) => tablesWith(at, { rows: ROWS, members: MEMBERS })
await runCases(
  {
    waitsForTheRunner,
    attachDoesNotWait,
    wrongDoesNotWait,
    wokenInVain,
    neverWoken,
    handlerRestarts,
    handlerEnds,
    killed,
  },
  () => false,
)
