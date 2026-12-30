/** The kernel's core in Rust, as the page and the Workers of a simulation have it. This is bundled with their program. */
import { type Around, type CoreModules, type Imports, RustCore } from "../../../kernel/core/core.ts"
import { answerOf } from "../../../kernel/core/reply.ts"
import { Answer } from "../../../kernel/core/shared-numbers.ts"
import type { HostCalls } from "../../../kernel/core/host-calls.ts"
import { PageInRust, PageOwner } from "../../../kernel/core/page-in-rust.ts"
import type { TableOwner } from "../../../kernel/core/host/table-owner.ts"
import type { WorkerInRust } from "../../../kernel/core/host/worker-in-rust.ts"
import type { KernelLayout } from "../../../kernel/tables/memory.ts"
import { addressesOf, type Tables } from "../../../kernel/core/tables.ts"
import { Errno, PAGE_OWNER } from "../../../kernel/tables/layout.ts"
import { AREAS } from "../../kernel/core/builds.ts"
import type { WasmAlone, WasmContext } from "../threads.ts"

const WORD_BYTES = Int32Array.BYTES_PER_ELEMENT
/** The part beside programs. Nobody has a program here, so it is a module without anything in it. */
const nothing = (): WebAssembly.Module =>
  new WebAssembly.Module(Uint8Array.of(0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00))
/** Every Worker that makes calls has a number below that of `AREAS`. The page and `PAGES_WORKER` have areas beside these. */
const tablesIn = ({ memory }: Pick<WasmContext, "memory">): Tables => ({
  tables: memory,
  ...AREAS,
})
/** The module is also told which of its planted faults counts. */
const told = (
  wasm: Pick<WasmContext, "memory" | "numbers">,
  { at, worker }: Pick<Around, "at" | "worker">,
): Record<string, number> => ({
  ...addressesOf(tablesIn(wasm), at, worker),
  ...wasm.numbers,
})
/** None of them, for what is made before a run and asked after it. */
const NO_FAULT = { planted: 0 } as const
/**
 * A missing Rust answer fails the run even when a caller would accept it. These exports use
 * the same answers for ordinary outcomes:
 *
 * - `take_over`: it says so that the Worker didn't have the lock, see `TakenOver`.
 * - `take_pages` and `rest`: only a file has pages and a place where the next step goes on. The part beside a program asks for both
 *   at a pipe too, and hears that it is none. `program.ts` looks at what they answer.
 */
const MAY_ANSWER_SO: ReadonlySet<string> = new Set(["take_over", "take_pages", "rest"])
export function leave(name: string): never {
  throw new Error(`the core in Rust left ${name} to TypeScript`)
}
type Call = (...given: unknown[]) => unknown
/** These replies would leave a call to the host or ask the page to bring a name first. */
const FOR_TYPESCRIPT: ReadonlySet<unknown> = new Set([Answer.NOT_HERE, Answer.FROM_PAGE])
/** One number, two in one, or a long one, see `Answer`, `Reply` and `LongAnswer` in `crates/kernel/abi`. */
const isOneOf = (answers: ReadonlySet<unknown>, answer: unknown): boolean =>
  typeof answer === "bigint"
    ? answers.has(answerOf(answer)) || answers.has(Number(answer))
    : answers.has(answer)
/** What the module offers. Every way to it goes through these, and `look` answers for it. */
const through = (
  offered: WebAssembly.Exports,
  look: (name: string, answer: unknown) => unknown,
): WebAssembly.Exports =>
  Object.fromEntries(
    Object.entries(offered).map(([name, value]) => {
      if (typeof value !== "function" || MAY_ANSWER_SO.has(name)) return [name, value]
      const call = value as Call
      const looked: Call = (...given) => look(name, call(...given))
      return [name, looked]
    }),
  )
const NOT_MADE: ReadonlySet<unknown> = new Set([Answer.NOT_HERE])
/**
 * For the disk suites. A program there hears `EIO` for a call that the module doesn't make, and for a disk that fails too, so only
 * the module's own answer can tell. The page may have to bring names and contents, which is no failure.
 */
export const makingAll = (offered: WebAssembly.Exports): WebAssembly.Exports =>
  through(offered, (name, answer) => (isOneOf(NOT_MADE, answer) ? leave(name) : answer))
/** Nothing is open under that number. */
const NOTHING_OPEN: ReadonlySet<unknown> = new Set([-Errno.BADF])
/**
 * When the page ends a program, its Worker may still run for a while, and has no open files any more. In the system that program
 * hears so, and its next change says that it has to stop. Here `heed` does at once, or the rules would take it for a call that fails.
 */
const watched = (offered: WebAssembly.Exports, heed: () => void): WebAssembly.Exports =>
  through(offered, (name, answer) => {
    const isLeft = isOneOf(FOR_TYPESCRIPT, answer)
    if (isLeft || isOneOf(NOTHING_OPEN, answer)) heed()
    return isLeft ? leave(name) : answer
  })
class OnlyRust extends RustCore {
  declare readonly kernel: WebAssembly.Exports
  /** The functions of the module itself. Another module can only call these with a vector. */
  readonly ownExports: WebAssembly.Exports
  constructor(modules: CoreModules, around: Around, sim: Imports, heed: () => void) {
    super(modules, around, sim)
    this.ownExports = this.kernel
    this.kernel = watched(this.kernel, heed)
  }
}
function modulesWith(kernel: WebAssembly.Module, wasm: Pick<WasmContext, "memory">): CoreModules {
  const bridge = nothing()
  return { kernel, bridge, sharedBridge: bridge, ...tablesIn(wasm) }
}
function newCore(kernel: TableOwner, wasm: WasmContext, modules: CoreModules): RustCore {
  const { sim } = wasm.codes.core!
  return new OnlyRust(modules, kernel, { sim, at: told(wasm, kernel) }, () => kernel.heed())
}
/** The production hosts still share SharedLock. Only awaitLock may acquire it from TypeScript.
 * The simulator rejects direct changes, nonblocking reads, takeovers and page callbacks under it.
 */
export function onlyWaits(kernel: TableOwner): void {
  const { mutex } = kernel
  const awaitLock = kernel.awaitLock.bind(kernel)
  const take = mutex.take.bind(mutex)
  let waits = false
  kernel.awaitLock = () => {
    waits = true
    try {
      awaitLock()
    } finally {
      waits = false
    }
  }
  mutex.take = () => (waits ? take() : leave("a lock outside awaitLock"))
  mutex.tryTake = () => leave("a nonblocking lock")
  mutex.takeOver = () => leave("a lock takeover")
  const refusing = async (_change: unknown, _limitMs?: number, isPointless?: () => boolean) =>
    kernel.worker === PAGE_OWNER && isPointless?.() ? undefined : leave("a lock through whenTaken")
  mutex.whenTaken = refusing as typeof mutex.whenTaken
}
/** For whoever has the tables alone. Nobody is told to stop then. */
export function coreAlone(around: Around, { memory, modules }: WasmAlone): RustCore {
  const at = told({ memory, numbers: NO_FAULT }, around)
  return new OnlyRust(modulesWith(modules.core!, { memory }), around, { at }, () => {})
}
/** The caller owns this area already. A reused Worker number must pass its birth check first. */
export function useRust(kernel: WorkerInRust, wasm: WasmContext): void {
  onlyWaits(kernel)
  kernel.attach(newCore(kernel, wasm, modulesWith(wasm.codes.core!.module, wasm)))
}

export function pageInRust(
  memory: SharedArrayBuffer,
  at: KernelLayout,
  wasm: WasmContext,
): PageOwner {
  const modules = modulesWith(wasm.codes.core!.module, wasm)
  return new PageOwner(memory, at, undefined, (owner) => {
    onlyWaits(owner)
    return new PageInRust(
      owner,
      modules,
      (error) => {
        throw error
      },
      () => newCore(owner, wasm, modules),
    )
  })
}

/** What nobody names or has open is freed in steps, as when the page closes a volume. It gives up after waiting for so long. */
export async function freeDeleted(kernel: TableOwner, limitMs: number): Promise<void> {
  while (await kernel.whenFree(() => kernel.core!.reapStep(), limitMs)) {}
}

/** What another module needs to call this core. */
export function offeredBy(core: HostCalls): WebAssembly.Exports {
  if (!(core instanceof OnlyRust)) throw new Error("this needs the core in Rust")
  return core.ownExports
}

/** What only tests call, in `crates/kernel/checks`. */
interface Checks {
  copy_words(worker: number, from: number, into: number, words: number): number
  change_pair(worker: number, pair: number, seen: number): number
  change_pair_and_close(
    worker: number,
    pair: number,
    seen: number,
    one: number,
    other: number,
  ): number
  change_names(worker: number, pair: number, seen: number): number
  break_pair(worker: number, pair: number, seen: number): number
  refuse_pair(worker: number, pair: number): number
}
function checksOf(kernel: TableOwner, wasm: WasmContext): Checks {
  const { module, sim } = wasm.codes.checks!
  const host = {
    woken: (slot: number) => kernel.onWake?.(slot),
    notes: () => lookAfter(kernel),
    closed: () => leave("a file in a folder of the computer"),
  }
  return new WebAssembly.Instance(module, {
    kernel: { memory: wasm.memory },
    at: told(wasm, kernel),
    host: { now: Date.now, moment: Date.now, ring() {}, spend() {}, ...host },
    sim,
  }).exports as unknown as Checks
}
/** Somebody has left a note about a terminal for whoever has the lock next. */
function lookAfter({ core }: TableOwner): void {
  if (core instanceof OnlyRust) core.lookAfter()
}
/** Makes a call again until it has got the lock. In the page this throws when somebody has it. */
export function onceFree(kernel: TableOwner, make: () => number): number {
  for (;;) {
    const answer = make()
    if (answer !== Answer.BUSY) return answer
    kernel.awaitLock()
  }
}
/** So many words of the tables from `at` on, as they are in one moment. */
export type Look = (at: number, words: number) => Int32Array
/** Nobody can change them meanwhile, because this takes the lock. */
export function lookInRust(kernel: TableOwner, wasm: WasmContext): Look {
  const checks = checksOf(kernel, wasm)
  return (at, words) => {
    const into = kernel.core!.stage.byteOffset
    const from = at * WORD_BYTES
    const answer = onceFree(kernel, () => checks.copy_words(kernel.worker, from, into, words))
    if (answer !== Answer.DONE) throw new Error(`a look at the tables answers ${answer}`)
    return kernel.words.slice(into / WORD_BYTES, into / WORD_BYTES + words)
  }
}
/** Changes two words together, with the lock and the undo log of the core. */
export class PairInRust {
  private readonly checks: Checks
  constructor(
    private readonly kernel: TableOwner,
    wasm: WasmContext,
    /** Where the words are, and three more for what each change has found there and how many there were. In bytes. */
    private readonly pair: number,
    private readonly seen: number,
  ) {
    this.checks = checksOf(kernel, wasm)
  }
  /** Whatever breaks it off leaves the lock and half a change behind, as in any call. The caller tidies up. */
  change(): void {
    const { kernel, checks, pair, seen } = this
    this.call(Answer.DONE, () => checks.change_pair(kernel.worker, pair, seen))
  }
  /** Instead of the two words it changes the names, as the disk Worker does. */
  changeNames(): void {
    const { kernel, checks, pair, seen } = this
    this.call(Answer.DONE, () => checks.change_names(kernel.worker, pair, seen))
  }
  /** In the same change the Worker closes these files, which it has open for itself. 0 stands for none. */
  changeAndClose(one: number, other: number): void {
    const { kernel, checks, pair, seen } = this
    this.call(Answer.DONE, () =>
      checks.change_pair_and_close(kernel.worker, pair, seen, one, other),
    )
  }
  /** Stops in the middle of the change and throws, as a call that breaks down. `inside` runs there. Then the core takes it back. */
  breakOff(inside: () => void): never {
    const { kernel, checks, pair, seen } = this
    const half = (): void => {
      try {
        this.call(Answer.DONE, () => checks.break_pair(kernel.worker, pair, seen))
      } catch (error) {
        if (error instanceof WebAssembly.RuntimeError) inside()
        throw error
      }
    }
    kernel.core!.whole(half)
    throw new Error("the change in Rust goes on after its end")
  }
  /** The same change, which the core has to take back by itself. */
  refuse(): void {
    const { kernel, checks, pair } = this
    this.call(-Errno.INVAL, () => checks.refuse_pair(kernel.worker, pair))
  }
  private call(expected: number, make: () => number): void {
    const answer = onceFree(this.kernel, make)
    if (answer !== expected) throw new Error(`the change in Rust answers ${answer}`)
  }
}
