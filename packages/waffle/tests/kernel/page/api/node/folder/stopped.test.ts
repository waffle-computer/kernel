/** A thread that is stopped by force in the middle of what a program does with a folder: the others get what it had. */
// Locks are part of the whole kernel only.
import { endProcess, setProcessWord } from "../../../../processes.ts"
import "../../../../../../kernel/core-install.ts"
import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { Open } from "../../../../../../kernel/abi/wire.ts"
import { computer } from "../../../../../../kernel/node/folder/computer.ts"
import { ForThreads } from "../../../../../../kernel/node/folder/for-threads.ts"
import { Table, TOP } from "../../../../../../kernel/node/folder/table.ts"
import { isOut } from "../../../../../../kernel/node/folder/turn.ts"
import { copyInto, copyOf, type Tables, tablesOf } from "../../../../compared-tables.ts"
import { Ended, Program } from "../../../../compare/program.ts"
import { FOLDER } from "../../../../core/outside.ts"
import { Access, P } from "../../../../../../kernel/tables/layout.ts"
import { MAX_FILES } from "../../../../core.ts"
import type { Task } from "../../../../../../kernel/worker/task/task.ts"
import { chooseForFile, testSteps } from "../../../../scene.ts"
import { AT_CWD, broken, GONE, makeWorld, newWorker, OTHER, type World } from "../../../../world.ts"
import { joins, mountIn } from "./in-world.ts"
import { computerWith, filesIn, openIn, Tree } from "./tree.ts"
import { auditKernel } from "../../../../audit/kernel.ts"

await chooseForFile(afterAll)
const THREAD = 1
const EXCLUSIVE = 2
const HANG_MS = 300_000
let tree: Tree
beforeEach(() => {
  tree = new Tree()
})
afterEach(() => tree.remove())

class Stopped extends Error {}
const openFile = ({ by }: World, caller: Task, path: string, oflags = 0): number =>
  by.open(caller, AT_CWD, `${FOLDER}/${path}`, true, oflags, Access.Read, 0, 0o600)

type Call = (world: World, caller: Task, fd: number) => unknown
/** Each is the call of a program that has `file` open and locked, and works in `a`. */
const CALLS: Readonly<Record<string, Call>> = {
  "closes a file": ({ by }, caller, fd) => by.close(caller, fd),
  ends: ({ kernel }, { slot }) => endProcess(kernel, slot, 0),
  "starts another program": ({ programs }, { slot }) => programs.prepareExec(slot),
  "opens a file": (world, caller) => openFile(world, caller, "a/file"),
  "makes a file": (world, caller) => openFile(world, caller, "new", Open.CREAT),
  "goes to another directory of the folder": ({ by }, caller) => by.chdir(caller, `${FOLDER}/a/b`),
  "leaves the folder": ({ by }, caller) => by.chdir(caller, "/"),
}
/** Those that close files. */
const CLOSING = ["closes a file", "ends", "starts another program", "leaves the folder"]
/** After what the call is stopped: a step on the kernel's tables, or on the one that the threads share about the folder. */
const After = { KERNEL: "kernel", FOLDER: "folder" } as const
type After = (typeof After)[keyof typeof After]
const SHARED = ["load", "store", "sub", "exchange", "compareExchange"] as const
/** What somebody has left who was stopped by force: of him nothing runs after that, not even what tidies up. */
interface Relic {
  readonly tables: Tables
  readonly table: SharedArrayBuffer
}
/** The descriptors that a table names, with the folder itself and those that it gives back once this thread is gone. */
function namedIn(buffer: SharedArrayBuffer): readonly number[] {
  const table = new Table(buffer.slice(0))
  const files: number[] = []
  const threads = new ForThreads(table, computerWith({ close: (file) => (files.push(file), 0) }))
  threads.ended(THREAD)
  return files.concat(table.left(), table.fileOf(TOP))
}
/** A system in which one Worker is going to be stopped. */
class Scene {
  private readonly world = makeWorld()
  private readonly table: Table
  private readonly live = tablesOf(this.world)
  private readonly other: World
  private readonly doomed: World
  private readonly waiter: Program
  private readonly fd: number
  private left = Infinity
  private after: After = After.KERNEL
  private relic: Relic | undefined
  private whileClosing: (() => void) | undefined
  /**
   * What only the stopped thread knew of. The page waits until it is out of its calls to the computer, but not for ever, and nobody can
   * close these when it was in one for too long.
   */
  private lost: readonly number[] = []
  constructor() {
    const { world } = this
    const { kernel, at, tasks } = world
    const [owner, waiter] = tasks as [Task, Task]
    this.other = newWorker(kernel.memory, at, OTHER, tasks)
    this.table = mountIn([world, this.other], tree, {})
    this.doomed = newWorker(kernel.memory, at, GONE, tasks, () => this.step(After.KERNEL))
    joins(this.doomed, this.table, THREAD, {
      close: (file) => {
        if (this.relic) return 0
        const work = this.whileClosing
        this.whileClosing = undefined
        work?.()
        return computer.close(file)
      },
    })
    setProcessWord(kernel, owner.slot, P.Worker, GONE)
    setProcessWord(kernel, waiter.slot, P.Worker, OTHER)
    this.fd = openFile(world, owner, "file", Open.CLOEXEC)
    expect(this.fd).toBeGreaterThanOrEqual(0)
    expect(world.by.chdir(owner, `${FOLDER}/a`)).toBe(0)
    world.seat.proc = owner
    expect(new Program(world, false).call("fd_flock", this.fd, EXCLUSIVE)).toBe(0)
    this.other.seat.proc = waiter
    this.waiter = new Program(this.other, false)
    expect(this.waitersLock(openFile(this.other, waiter, "file"))).toBe(Ended.WAITS)
  }
  private waitersFd = 0
  private waitersLock(fd = this.waitersFd): unknown {
    this.waitersFd = fd
    return this.waiter.call("fd_flock", fd, EXCLUSIVE)
  }
  private step(after: After): void {
    if (after !== this.after || this.left-- > 0) return
    this.stop()
  }
  private stop(): never {
    this.relic ??= {
      tables: copyOf(this.live),
      table: this.table.buffer.slice(0),
    }
    throw new Stopped()
  }
  /**
   * One call closes two files. While the computer closes the first of them, another program opens `path`, which gets the row of a closed
   * file if anybody can have it by then. After that the call is stopped, or it goes on, and the program ends. Answers the descriptor of
   * the other one.
   */
  opensWhileClosing(path: string, isStopped: boolean): number {
    const { fd, world } = this
    const [owner] = world.tasks as [Task]
    const files = [fd, openFile(world, owner, "a/b/file", Open.CLOEXEC)]
    const closed = files.map((file) => world.kernel.file(owner.slot, file))
    let opened = -1
    this.whileClosing = () => {
      opened = this.opensInRow(closed, path)
      if (isStopped) this.stop()
    }
    expect(this.stops(CALLS["starts another program"]!, Infinity, After.KERNEL)).toBe(isStopped)
    if (!isStopped) endProcess(world.kernel, owner.slot, 0)
    return opened
  }
  /** Each file that is opened takes the next free row. After all of them it is any row. */
  private opensInRow(rows: readonly number[], path: string): number {
    const { other } = this
    const { proc } = other.seat
    let fd = openFile(other, proc, path)
    for (let i = 0; i < MAX_FILES && !rows.includes(other.kernel.file(proc.slot, fd)); i++) {
      this.closeOther(fd)
      fd = openFile(other, proc, path)
    }
    return fd
  }
  /** Counts all that anybody does with the folder's table from now on. Answers what ends that. */
  private watchTable(): () => void {
    const spies = SHARED.map((name) => {
      const real = Atomics[name].bind(Atomics) as (...given: unknown[]) => never
      return spyOn(Atomics, name).mockImplementation((...given: unknown[]) => {
        const was = real(...given)
        if ((given[0] as Int32Array).buffer === this.table.buffer) this.step(After.FOLDER)
        return was
      })
    })
    return () => {
      for (const spy of spies) spy.mockRestore()
    }
  }
  /** Whether the thread was in no call of the computer. Otherwise the page would have waited until it is out. */
  get wasOut(): boolean {
    return isOut(this.table.turnAt(THREAD))
  }
  /** What it leaves when it is stopped there. Undefined when the call was over before that step. */
  private relicOf(call: Call, at: number, after: After): Relic | undefined {
    const [owner] = this.world.tasks
    this.doomed.seat.proc = owner!
    this.left = at
    this.after = after
    const end = after === After.FOLDER ? this.watchTable() : undefined
    try {
      call(this.doomed, owner!, this.fd)
      return undefined
    } catch (error) {
      if (!(error instanceof Stopped)) throw error
      return this.relic
    } finally {
      end?.()
      this.left = Infinity
    }
  }
  /** False when the call was over before that step. */
  stops(call: Call, at: number, after: After): boolean {
    const relic = this.relicOf(call, at, after)
    if (!relic) return false
    copyInto(this.live, relic.tables)
    new Uint8Array(this.table.buffer).set(new Uint8Array(relic.table))
    if (this.wasOut) return true
    const named = new Set(namedIn(relic.table))
    this.lost = filesIn(tree).filter((file) => !named.has(file))
    return true
  }
  /** The page looks after the thread that is gone, and another Worker buries it. Either can be first. */
  async lookAfter(isPageFirst: boolean): Promise<void> {
    const threads = new ForThreads(this.table, computer)
    if (isPageFirst) threads.ended(THREAD)
    await this.other.kernel.recover(GONE)
    if (!isPageFirst) threads.ended(THREAD)
  }
  /** What is wrong once somebody has. The one who waits closes his file too, and then nothing but the folder is open. */
  wrong(): readonly string[] {
    const { other, table, waiter, waitersFd } = this
    const { by, kernel, seat } = other
    for (const file of this.lost) computer.close(file)
    const said = broken(other).slice()
    const isOpen = openIn(tree).toSorted().join()
    if (isOpen !== [tree.top, tree.at("file")].join()) said.push(`open: ${isOpen}`)
    const lock = this.waitersLock()
    if (lock !== 0) said.push(`the lock of the one who waits: ${String(lock)}`)
    waiter.goOn()
    expect(by.close(seat.proc, waitersFd)).toBe(0)
    const left = openIn(tree).join()
    if (left !== tree.top || table.hasFiles) said.push(`left: ${left}`)
    return said.concat(auditKernel(kernel))
  }
  closeOther(fd: number): void {
    const { by, seat } = this.other
    expect(fd).toBeGreaterThanOrEqual(0)
    expect(by.close(seat.proc, fd)).toBe(0)
  }
  get wakes(): number {
    const { kernel, seat } = this.other
    return kernel.proc(seat.proc.slot, P.Wake)
  }
  /** Closes also what only the stopped thread knew of. The next scene counts what is open in the same tree. */
  end(): void {
    for (const file of filesIn(tree)) computer.close(file)
  }
}
/** What is wrong when it is stopped at this step. Undefined when the call was over before that. */
async function stoppedAt(
  at: number,
  call: Call,
  isPageFirst: boolean,
  after: After,
): Promise<readonly string[] | undefined> {
  const scene = new Scene()
  try {
    const before = scene.wakes
    if (!scene.stops(call, at, after)) return undefined
    if (after === After.FOLDER && !scene.wasOut) return []
    await scene.lookAfter(isPageFirst)
    const isWoken = scene.wakes !== before
    return scene.wrong().concat(isWoken ? [] : ["the one who waits is not woken"])
  } finally {
    scene.end()
  }
}
test(
  "whoever closes files closes all of them, and never what others have opened since, also when he is stopped in the middle",
  async () => {
    for (const looksAfter of [undefined, { isPageFirst: true }, { isPageFirst: false }]) {
      const scene = new Scene()
      try {
        const fd = scene.opensWhileClosing("a/file", looksAfter !== undefined)
        if (looksAfter) await scene.lookAfter(looksAfter.isPageFirst)
        expect(openIn(tree)).toContain(tree.at("a/file"))
        scene.closeOther(fd)
        expect(scene.wrong()).toEqual([])
      } finally {
        scene.end()
      }
    }
  },
  HANG_MS,
)
/** Tries each step until the call is over before that one. */
async function stoppedEverywhere(call: Call, after: After): Promise<void> {
  for (const isPageFirst of [true, false]) {
    let at = 0
    for (let wrong = await stoppedAt(at, call, isPageFirst, after); wrong; at++) {
      expect({ at, isPageFirst, wrong }).toEqual({ at, isPageFirst, wrong: [] })
      wrong = await stoppedAt(at + 1, call, isPageFirst, after)
    }
    expect(at).toBeGreaterThan(0)
  }
}
for (const [what, call] of Object.entries(CALLS))
  testSteps(
    `whoever is stopped while a program ${what} leaves no file, and nobody waits for its lock`,
    () => stoppedEverywhere(call, After.KERNEL),
    HANG_MS,
  )
test.each(CLOSING)(
  "the same after each step on the folder's table while a program %s",
  (what) => stoppedEverywhere(CALLS[what]!, After.FOLDER),
  HANG_MS,
)
