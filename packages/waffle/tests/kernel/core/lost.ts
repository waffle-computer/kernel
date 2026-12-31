/** A Worker is lost in the middle of a change, and another one takes that back. Import it before the core, see `between-stores.ts`. */
import { beforeStores } from "./between-stores.ts"
import { settle } from "../../../kernel/tables/undo.ts"
import { addressesOf } from "../../../kernel/core/tables.ts"
import { copyOf, type Tables } from "../compared-tables.ts"
import { clock, type World } from "../world.ts"
import { coreFile } from "./files.ts"
import { transparent } from "./sim.ts"
import { memories } from "./version.ts"

const nothing = (): void => {}
class Stopped extends Error {}

export class Doomed {
  private left = Infinity
  private taken = 0
  private relic: Tables | undefined
  /** `make` makes the Worker, which says each of its steps to `step`. */
  constructor(
    private readonly live: Tables,
    private readonly make: (step: () => void) => World,
  ) {}
  /** Makes a change up to the step `stop`. Answers false when it was over before that. */
  isLostAt(stop: number, change: (world: World) => number): boolean {
    this.relic = undefined
    const world = this.make(this.step)
    this.left = stop
    this.taken = 0
    try {
      const errno = change(world)
      if (errno !== 0) throw new Error(`the change fails with ${errno}`)
      return false
    } catch (error) {
      if (!(error instanceof Stopped)) throw error
      this.live.kernel.set(this.relic!.kernel)
      this.live.store.set(this.relic!.store)
      return true
    } finally {
      this.left = Infinity
    }
  }
  /** Makes the whole change, and answers how many steps that takes. */
  stepsOf(change: (world: World) => number): number {
    if (this.isLostAt(Infinity, change)) throw new Error("the change has no end")
    return this.taken
  }
  private readonly step = (): void => {
    this.taken++
    if (this.left-- > 0) return
    this.relic ??= copyOf(this.live)
    throw new Stopped()
  }
}

/** Takes over from the Worker `gone`, and its change back. Answers how many words that were. `before` runs before each store. */
export type TakeOver = (taker: World, gone: number, before?: () => void) => number
/** Only the build with steps has it, and not every run makes that build. So a script asks for it once it has a case to run. */
export async function loadInRust(): Promise<TakeOver> {
  const paused = await WebAssembly.compile(await coreFile("checked/checks.wasm"))
  return ({ kernel, at }, gone, before = nothing) => {
    const tables = memories.get(kernel.memory)!
    const { exports } = new WebAssembly.Instance(paused, {
      kernel: { memory: tables.tables },
      at: addressesOf(tables, at, kernel.worker),
      host: {
        now: () => clock.now,
        woken: nothing,
        ring: nothing,
        notes: nothing,
        spend: nothing,
        closed: nothing,
      },
      sim: { ...transparent(tables.tables, before) },
    })
    const { take_over: take } = exports as unknown as {
      take_over(worker: number, gone: number): number
    }
    return take(kernel.worker, gone)
  }
}
/** The host can settle the shared undo log without constructing a comparison file store. */
export const inTypeScript: TakeOver = ({ files, words, at }, gone, before = nothing) => {
  if (!files.lock.takeOver(gone + 1)) return 0
  try {
    return beforeStores(before, () => settle(words, at))
  } finally {
    files.lock.drop()
  }
}
