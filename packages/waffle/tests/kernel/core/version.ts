/** A choice applies to new tables. Each subsequent Worker uses the choice that owns its memory. */
import type { Seat } from "../../../kernel/abi/placement.ts"
import type { Guest } from "../../../kernel/abi/wire.ts"
import { type Around, type CoreModules, RustCore } from "../../../kernel/core/core.ts"
import { bindOn } from "../../../kernel/core/host/bind.ts"
import { WorkerInRust } from "../../../kernel/core/host/worker-in-rust.ts"
import type { TableOwner } from "../../../kernel/core/host/table-owner.ts"
import { wordsOf, type BytesOf } from "../../../kernel/core/source.ts"
import type { Binding, WorkerCalls } from "../../../kernel/worker/task/binding.ts"
import type { SharedDisk } from "../../../store/disk/disk.ts"
import type { MakeHelpers } from "../../../store/disk/helpers.ts"
import { fiveCalls, newMemory } from "../core.ts"
import type { FiveCalls } from "../../../kernel/abi/file-calls.ts"
import { G, MAX_WORKERS, W, WORKER_BASE } from "../../../kernel/tables/layout.ts"
import { makerInTypeScript, takeOverInTypeScript, workerInTypeScript } from "../in-typescript.ts"
import { fiveInRust, type Stops, type WorkerSeat } from "../selected-world.ts"
import type { World } from "../world.ts"
import { diskStart } from "../../../kernel/core/disk/parts.ts"
import { DiskCore, inRust } from "../../../kernel/core/disk/disk.ts"
import type { FreeRows } from "../../../kernel/core/disk/names.ts"
import type { PagesInRust } from "../../../kernel/core/disk/pages.ts"
import { makePart } from "../../../kernel/core/making-in-rust.ts"
import { type Order, partsOf } from "../../../kernel/core/making.ts"
import { compileCore, modulesFrom } from "../../../kernel/core/load.ts"
import type { GroupTable } from "../../../kernel/core/memory-groups.ts"
import { newTables, type Tables } from "../../../kernel/core/tables.ts"
import { Head } from "../../../kernel/tables/store.ts"
import type { KernelLayout } from "../../../kernel/tables/memory.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import { AREAS, buildOf, Core, coreNamed, memories } from "./builds.ts"
import { CheckedCore, type Tally, TimedCore } from "./checked.ts"
import { type Sim, stoppable, transparent } from "./sim.ts"

type Compiled = Awaited<ReturnType<typeof compileCore>>
export interface Answering {
  modules: Compiled | undefined
  tables: (at: KernelLayout) => SharedArrayBuffer
  five: (calls: WorkerCalls, seat: Seat<Task>, guest: Guest, step?: () => void) => FiveCalls
  isStepped: boolean
  isRepaired: boolean
  isChosen: boolean
  takeOver: (world: World, gone: number) => void
  disk: (kernel: TableOwner) => DiskSide
}
interface Evicting {
  evict(page: number): void
}
const NO_ROW = 0
/** More than any table has. A module takes no larger number, and the disk Worker adds some to it. */
export const MOST_ROWS = 2 ** 30
interface MakesRoom {
  makeRoom(rows: number, slots: number, keep: number): boolean
}
/** Nobody but a test names a single page. */
export const cacheOf = <Cache>(disk: SharedDisk): Cache =>
  (disk as unknown as { readonly cache: Cache }).cache
export interface DiskSide {
  readonly make: MakeHelpers
  /** The disk has answered, and whoever waits for it looks again. */
  readonly answered: () => void
  /** This page leaves memory if it can. One that was used since the last time has another chance. */
  readonly letGo: (disk: SharedDisk, page: number) => void
  /** All names leave memory that can. */
  readonly namesGo: (disk: SharedDisk) => void
}
export { memories } from "./builds.ts"
/** What the calls needed, in the build for tests. */
export const tallies: Tally[] = []
/** How many calls the core has answered since `tallies` was empty. */
export const answered = (): number => tallies.reduce((sum, { taken }) => sum + taken, 0)

const choices = new WeakMap<SharedArrayBuffer, Answering>()
const unchosen: Answering = {
  modules: undefined,
  tables: newMemory,
  five: (calls, seat, guest) =>
    "fast" in calls ? fiveCalls(calls, seat, guest) : fiveInRust(calls, seat, guest),
  isStepped: true,
  isRepaired: false,
  isChosen: false,
  disk: ({ memory, at }) => diskWorker(memory, at).side,
  takeOver: recover,
}
export const answering = { ...unchosen }

/** A host can register its modules before any fixture seat or disk has been opened. */
function registeredChoice(memory: SharedArrayBuffer): Answering | undefined {
  const known = choices.get(memory)
  if (known) return known
  const tables = memories.get(memory)
  if (!tables || !hasModules(tables)) return undefined
  const checked = WebAssembly.Module.imports(tables.kernel).some(({ module }) => module === "sim")
  const supplied = rust(tables, checked)
  choices.set(memory, supplied)
  return supplied
}

/** Remember a snapshot, as comparison runs alternate the active build between two live worlds. New tables may get that of others. */
export function choiceFor(memory: SharedArrayBuffer, given?: Answering): Answering {
  const known = registeredChoice(memory)
  if (known) return known
  if (!given) requireChoice()
  const choice = { ...(given ?? answering) }
  choices.set(memory, choice)
  return choice
}

function hasModules(tables: Tables): tables is CoreModules {
  return (
    "kernel" in tables &&
    tables.kernel instanceof WebAssembly.Module &&
    "bridge" in tables &&
    tables.bridge instanceof WebAssembly.Module &&
    "sharedBridge" in tables &&
    tables.sharedBridge instanceof WebAssembly.Module
  )
}

export function requireChoice(): void {
  const named = globalThis.process?.env.LAB_CORE
  if (!answering.isChosen && coreNamed(named) !== Core.TYPESCRIPT)
    throw new Error(`This would try TypeScript and not ${named}: see \`chooseForFile\` in scene.ts`)
}

/** A host has already selected and compiled the modules for this memory. */
export function besideCore(memory: SharedArrayBuffer, core: RustCore | undefined): void {
  if (core && wordsOf(core.modules) !== memory) throw new Error("wrong tables for the host core")
  const known = registeredChoice(memory)
  if (known && known.modules?.kernel !== core?.modules.kernel)
    throw new Error("another build owns these tables")
  if (known) return
  if (core) memories.set(memory, core.modules)
  const choice = core
    ? rust(core.modules, core instanceof CheckedCore)
    : { ...unchosen, isChosen: true }
  choices.set(memory, choice)
}

/** For the next one in this process, who has to choose again. */
export const forgetCore = (): void => void Object.assign(answering, unchosen)
/** How often a lost Worker had the lock, and what was undone then. They are for the reports, and no part of what a call has left. */
export const COUNTS = [G.LocksRecovered, G.UpdatesUndone, G.WordsUndone] as const
/** Where a take-over also says that the Worker is gone, as `bury` does after it. The page and the disk Worker have no such word. */
export const stateOf = (gone: number): readonly number[] =>
  gone < MAX_WORKERS ? [WORKER_BASE + gone * W.WORDS + W.State] : []
/** What this word is once whoever takes the lock over has taken back the change that the lost Worker was at. */
export function settledWord({ words, at }: Pick<World, "words" | "at">, word: number): number {
  const log = at.base + at.undo
  const count = words[at.base + Head.UNDO]!
  // The oldest note of a word is put back last.
  for (let i = 0; i < count; i++) if (words[log + i * 2] === word) return words[log + i * 2 + 1]!
  return words[word]!
}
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
  const choice = rust(modules, core !== Core.RUST)
  return () => void Object.assign(answering, choice)
}

function tablesFor(modules: Compiled, at: KernelLayout, groups?: GroupTable): SharedArrayBuffer {
  const tables = newTables(at, AREAS, groups)
  const memory = wordsOf({ ...modules, ...tables })
  memories.set(memory, tables)
  return memory
}
/** New tables of the core that answers, also with rows for groups that share a memory. */
export function tablesWith(at: KernelLayout, groups: GroupTable): SharedArrayBuffer {
  if (!answering.modules) throw new Error("only the core in Rust has memory groups")
  return tablesFor(answering.modules, at, groups)
}

function rust(modules: Compiled, isStepped: boolean): Answering {
  const tables = (at: KernelLayout): SharedArrayBuffer => tablesFor(modules, at)
  return { ...unchosen, modules, isStepped, tables, isRepaired: true, isChosen: true }
}

function onTables(memory: SharedArrayBuffer, selected: Answering): CoreModules {
  const tables = memories.get(memory)
  if (!tables || !selected.modules || !Object.is(tables.tables.buffer, memory))
    throw new Error("missing Rust modules for these tables")
  const { kernel, bridge, sharedBridge } = selected.modules
  return { ...tables, kernel, bridge, sharedBridge }
}

function recover(world: World, gone: number): void {
  const { kernel, words } = world
  if (!kernel.core) return takeOverInTypeScript(world, gone)
  const said = stateOf(gone).concat(COUNTS)
  const before = said.map((word) => settledWord(world, word))
  if (kernel.core.takeOver(gone) === undefined) return
  for (const [i, word] of said.entries()) words[word] = before[i]!
}

export function makeOrders(calls: WorkerCalls): (order: Order) => number {
  if ("fast" in calls) return makerInTypeScript(calls)
  return (order) => madeInRust(calls.core, order)
}

export function madeInRust(core: RustCore, order: Order): number {
  for (const part of partsOf([order])) {
    const { answer } = makePart(core, part)
    if (answer !== 0) return answer
  }
  return 0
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
function withLockPause(all: CoreModules, kernel: Around, stops: Stops, step: () => void): Sim {
  const { tables } = all
  const look = watch.stores?.(all, { kernel })
  const lock = kernel.at.base + Head.LOCK
  const words = new Int32Array(tables.buffer)
  const pause = (site: number, address: number): void => {
    look?.(site, address)
    step()
    if (address >> 2 === lock && words[lock] === 0) stops.beforeLock()
  }
  return { ...stoppable(tables, step, look), pause }
}
const nothing = (): void => {}

export function workerFor(setup: WorkerSeat, selected: Answering): Binding {
  if (!selected.modules) return workerInTypeScript(setup)
  const { memory, at, worker, bell, stops, step = nothing } = setup
  const modules = onTables(memory, selected)
  const owner = new WorkerInRust(memory, at, worker, bell)
  return bindOn(owner, (around) => {
    if (!selected.isStepped) return new TimedCore(modules, around)
    const sim = withLockPause(modules, around, stops, step)
    const core = new CheckedCore(modules, around, step, sim)
    tallies.push(core.tally)
    return core
  })
}

interface BoundDisk {
  readonly kernel: TableOwner
  readonly side: DiskSide
}
const disks = new WeakMap<SharedArrayBuffer, BoundDisk>()

/** A second Worker must not relink the disk and clear the first one's pending reply. */
export function diskWorker(
  memory: SharedArrayBuffer,
  at: KernelLayout,
  makeDisk?: (kernel: TableOwner) => DiskCore,
): BoundDisk {
  const known = disks.get(memory)
  if (known) {
    if (makeDisk) throw new Error("the disk is already bound")
    return known
  }
  const selected = choiceFor(memory)
  const core = selected.modules && onTables(memory, selected)
  const start = diskStart({ memory, at, core }, (_, kernel) => () => {
    const disk = makeDisk ? makeDisk(kernel) : new DiskCore(diskCore(kernel))
    return { make: inRust(disk), answered: () => disk.answered() }
  })
  const { kernel } = start
  const side = { ...start.begin(), ...eviction(at, core !== undefined) }
  const bound = { kernel, side }
  disks.set(memory, bound)
  return bound
}

interface RustNames {
  makeRoom(wanted: FreeRows, keep?: number): boolean
}
/** A test may ask one page or every possible name to leave. */
function eviction(at: KernelLayout, inRust: boolean): Pick<DiskSide, "letGo" | "namesGo"> {
  if (inRust)
    return {
      letGo: (disk, page) => void cacheOf<PagesInRust>(disk).letGo(page - 1, 1, at.pages),
      namesGo: (disk) =>
        void (disk.names as unknown as RustNames).makeRoom({
          inodes: MOST_ROWS,
          entries: MOST_ROWS,
        }),
    }
  return {
    letGo: (disk, page) => disk.locked(() => cacheOf<Evicting>(disk).evict(page)),
    namesGo: (disk) =>
      void (disk.names as unknown as MakesRoom).makeRoom(MOST_ROWS, MOST_ROWS, NO_ROW),
  }
}
/** The core of a disk Worker, where the core is in Rust. A test may look at its stores too. The checked build calls `step` at each. */
export function diskCore(kernel: TableOwner, step: () => void = nothing): RustCore {
  const selected = choiceFor(kernel.memory)
  const modules = onTables(kernel.memory, selected)
  if (!selected.isStepped) return new RustCore(modules, kernel)
  const look = watch.stores?.(modules, { kernel })
  const sim = transparent(modules.tables, nothing)
  const pause = (site: number, address: number): void => {
    look?.(site, address)
    step()
  }
  return new CheckedCore(modules, kernel, undefined, { ...sim, pause })
}
