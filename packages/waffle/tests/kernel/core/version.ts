/** Puts the Rust module in the place of TypeScript for the five calls of a small kernel without programs, see `../world.ts`. */
import { wrapped } from "../../../kernel/abi/gate.ts"
import { causeOf, ENDLESS, type Seat } from "../../../kernel/abi/placement.ts"
import type { Guest } from "../../../kernel/abi/wire.ts"
import { type CoreModules, type Imports, RustCore } from "../../../kernel/core/core.ts"
import type { BytesOf } from "../../../kernel/core/source.ts"
import { DiskCore, inRust } from "../../../kernel/core/disk/disk.ts"
import type { FreeRows } from "../../../kernel/core/disk/names.ts"
import type { PagesInRust } from "../../../kernel/core/disk/pages.ts"
import { makePart } from "../../../kernel/core/making-in-rust.ts"
import { type Order, partsOf } from "../../../kernel/core/making.ts"
import { compileCore, modulesFrom } from "../../../kernel/core/load.ts"
import { newTables, type Tables } from "../../../kernel/core/tables.ts"
import type { Waits } from "../../../kernel/core/waits.ts"
import { type CombinedCalls, fiveCalls, type Kernel } from "../core.ts"
import { type FiveCalls, SIGNATURES } from "../../../kernel/abi/file-calls.ts"
import { G, MAX_WORKERS, PAGE_OWNER, W, WORKER_BASE } from "../../../kernel/tables/layout.ts"
import { Head } from "../../../kernel/tables/store.ts"
import type { KernelLayout } from "../../../kernel/tables/memory.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import { answering, cacheOf, MOST_ROWS, SteppedFiles } from "../world.ts"
import { AREAS, buildOf, Core, coreNamed } from "./builds.ts"
import { CheckedCore, type Tally, TimedCore } from "./checked.ts"
import { type Sim, stoppable, transparent } from "./sim.ts"

/** The imports that a program would have, by the names of the contract. */
const IMPORTS = {
  open: ["runtime_fs", "path_open_mode"],
  dup: ["runtime_proc", "fd_dup"],
  close: ["wasi_snapshot_preview1", "fd_close"],
  stat: ["runtime_fs", "path_filestat_ext"],
  mask: ["runtime_proc", "signal_mask"],
} as const
type Name = keyof typeof IMPORTS
type Call = (...args: unknown[]) => number

/** The arguments as a program gives them: whole rights, and those that nobody reads. */
function asProgram(signature: string, args: readonly number[]): readonly unknown[] {
  let next = 0
  return Array.from(signature, (type) => {
    if (type === "x") return 0n
    const value = args[next++]!
    return type === "n" ? BigInt(value >>> 0) : value
  })
}
/** The Wasm memory of each set of tables. A Worker that gets both from another one adds them. */
export const memories = new WeakMap<SharedArrayBuffer, Tables>()
/** What the calls needed, in the build for tests. */
export const tallies: Tally[] = []
/** How many calls the core has answered since `tallies` was empty. */
export const answered = (): number => tallies.reduce((sum, { taken }) => sum + taken, 0)
interface MakesRoom {
  makeRoom(wanted: FreeRows, keep?: number): boolean
}
let chosenModules:
  | { readonly modules: Awaited<ReturnType<typeof compileCore>>; readonly isStepped: boolean }
  | undefined
const unchosen = { ...answering }
/** For the next one in this process, who has to choose again. */
export const forgetCore = (): void => void Object.assign(answering, unchosen)
/** How often a lost Worker had the lock, and what was undone then. They are for the reports, and no part of what a call has left. */
export const COUNTS = [G.LocksRecovered, G.UpdatesUndone, G.WordsUndone] as const
/** Where a take-over also says that the Worker is gone, as `bury` does after it. The page and the disk Worker have no such word. */
export const stateOf = (gone: number): readonly number[] =>
  gone < MAX_WORKERS ? [WORKER_BASE + gone * W.WORDS + W.State] : []
/** From now on this core answers. */
export async function chooseCore(chosen: string | undefined, bytesOf: BytesOf): Promise<void> {
  const core = coreNamed(chosen)
  if (core === Core.TYPESCRIPT) return void Object.assign(answering, unchosen, { isChosen: true })
  const select = await prepareCore(core, bytesOf)
  select()
}

/** A group can alternate builds without recompiling them. Select before making
 * each world, including its disk. Worlds never share tables or instances.
 */
export async function prepareCore(
  core: Exclude<Core, typeof Core.TYPESCRIPT>,
  bytesOf: BytesOf,
): Promise<() => void> {
  const modules = await compileCore(modulesFrom(buildOf(core, bytesOf)))
  return () => selectCore(modules, core !== Core.RUST)
}

function selectCore(modules: Awaited<ReturnType<typeof compileCore>>, isStepped: boolean): void {
  answering.isStepped = isStepped
  chosenModules = { modules, isStepped }
  answering.isRepaired = true
  answering.isChosen = true
  answering.tables = (at) => {
    const tables = newTables(at, AREAS)
    const words = tables.tables.buffer as unknown as SharedArrayBuffer
    memories.set(words, tables)
    return words
  }
  answering.disk = (kernel) => {
    const core = new DiskCore(diskCore(kernel))
    return {
      make: inRust(core),
      answered: () => core.answered(),
      letGo: (disk, page) => void cacheOf<PagesInRust>(disk).letGo(page - 1, 1, kernel.at.pages),
      namesGo: (disk) =>
        void (disk.names as unknown as MakesRoom).makeRoom({
          inodes: MOST_ROWS,
          entries: MOST_ROWS,
        }),
    }
  }
  answering.maker =
    ({ kernel }) =>
    (order) =>
      madeInRust(kernel.core as RustCore, order)
  answering.takeOver = ({ kernel, words }, gone) => {
    const said = stateOf(gone).concat(COUNTS)
    const before = said.map((word) => words[word]!)
    ;(kernel.core as RustCore).takeOver(gone)
    for (const [i, word] of said.entries()) words[word] = before[i]!
  }
  answering.five = (calls, seat, guest, step) =>
    besideWorld(
      { ...modules, ...memories.get(calls.kernel.memory)! },
      isStepped,
      calls,
      seat,
      guest,
      step,
    )
}
export function madeInRust(core: RustCore, order: Order): number {
  for (const part of partsOf([order])) {
    const { answer } = makePart(core, part)
    if (answer !== 0) return answer
  }
  return 0
}
/** The five calls wait for nothing but the lock in Rust, and there is no program here whose signal handlers could run. Each world adds the lock and its pause. */
const never = (): never => {
  throw new Error("nothing here waits")
}
const NO_WAITS: Omit<Waits, "pause" | "may_sleep"> = {
  wait: never,
  wait_once: never,
  transfer: never,
  wait_again: never,
  renew: never,
  wait_on: never,
  called: (() => 0) as WebAssembly.ImportValue,
  now: never,
  of_shared: never,
  of_wall: never,
  wait_for_lock: never,
  let_go: never,
  handles: (() => {}) as WebAssembly.ImportValue,
  broken_pipe: never,
  progress: never,
  go_on_from: never,
  alarm_is_set: never,
}

/** A test may look at every pause, see `store-check.ts`. */
export const watch: {
  stores?:
    | ((tables: Tables, calls: InWorker) => (site: number, address: number) => void)
    | undefined
} = {}
/** Which Worker makes the calls, and how large its tables are. */
export interface InWorker {
  readonly kernel: { readonly at: KernelLayout; readonly worker: number }
}
/** Runs `step` at every pause, and `beforeLock` when the module is about to take the lock. */
function withLockPause(all: CoreModules, calls: CombinedCalls, step: () => void): Sim {
  const { tables } = all
  const { files, kernel } = calls
  const look = watch.stores?.(all, calls)
  const lock = kernel.at.base + Head.LOCK
  const words = new Int32Array(tables.buffer)
  const pause = (site: number, address: number): void => {
    look?.(site, address)
    step()
    if (address >> 2 === lock && words[lock] === 0 && files instanceof SteppedFiles)
      files.beforeLock()
  }
  return { ...stoppable(tables, step, look), pause }
}
/** The core of a disk Worker, where the core is in Rust. A test may look at its stores too. The checked build calls `step` at each. */
export function diskCore(kernel: Kernel, step: () => void = () => {}): RustCore {
  if (!chosenModules) throw new Error("the core is in TypeScript")
  const modules = { ...chosenModules.modules, ...memories.get(kernel.memory)! }
  if (!chosenModules.isStepped) return new RustCore(modules, kernel)
  const look = watch.stores?.(modules, { kernel })
  const sim = transparent(modules.tables, () => {})
  const pause = (site: number, address: number): void => {
    look?.(site, address)
    step()
  }
  return new CheckedCore(modules, kernel, undefined, { ...sim, pause })
}
function besideWorld(
  modules: CoreModules,
  isChecked: boolean,
  calls: CombinedCalls,
  seat: Seat<Task>,
  guest: Guest,
  step: () => void = () => {},
): FiveCalls {
  const { kernel } = calls
  const core = isChecked
    ? new CheckedCore(modules, kernel, step, withLockPause(modules, calls, step))
    : new TimedCore(modules, kernel)
  if (core instanceof CheckedCore) tallies.push(core.tally)
  kernel.core = core
  // The page's core keeps its own, and asks nobody.
  if (kernel.worker !== PAGE_OWNER) core.askThrough(calls.files.questions)
  core.readFrom(calls.image)
  const others = fiveCalls(calls, seat, guest)
  // As in a program, where the quick way comes first and the other one is behind the same gate.
  const slow: Record<Name, unknown> = { ...others, mask: others.quickMask }
  const imports: Imports = { runtime_fs: {}, runtime_proc: {}, wasi_snapshot_preview1: {} }
  const names = Object.keys(IMPORTS) as Name[]
  for (const name of names)
    imports[IMPORTS[name][0]]![IMPORTS[name][1]] = wrapped(
      SIGNATURES[name],
      slow[name] as WebAssembly.ImportValue,
      seat.broken,
    )
  const budget = new WebAssembly.Global({ value: "i32", mutable: true }, ENDLESS)
  // Changes of the signal mask come to one now and then. Nobody else could run here meanwhile.
  const pause = (): number => {
    budget.value = ENDLESS
    return 0
  }
  const waits = {
    ...NO_WAITS,
    pause: pause as WebAssembly.ImportValue,
    may_sleep: (() => Number(core.around.mutex.mayPark)) as WebAssembly.ImportValue,
    wait_for_lock: (() => core.around.awaitLock()) as WebAssembly.ImportValue,
  }
  const pages = (): number => guest.pages()
  const beside = core.beside(guest.memory, pages, imports, budget, waits, seat.broken)
  const through = (name: Name): Call => {
    const call = imports[IMPORTS[name][0]]![IMPORTS[name][1]] as unknown as Call
    return (...args) => {
      beside.enter(seat.proc.slot)
      try {
        return call(...asProgram(SIGNATURES[name], args as number[]))
      } catch (error) {
        throw causeOf(seat, error)
      }
    }
  }
  return {
    open: through("open"),
    dup: through("dup"),
    close: through("close"),
    stat: through("stat"),
    quickMask: through("mask"),
    mask: others.mask,
  }
}
