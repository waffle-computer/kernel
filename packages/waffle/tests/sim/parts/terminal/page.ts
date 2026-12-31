/** The page: it draws, types, asks for sizes, and buries Workers. It uses the real screen and the real undertaker. */
import { Notices } from "../../../../kernel/page/own/notices.ts"
import { type Mortal, Undertaker } from "../../../../kernel/page/burial.ts"
import { type Screen, Screens } from "../../../../kernel/terminals/screen.ts"
import { Typed as Keys } from "../../../../kernel/terminals/typed.ts"
import type { PageOwner } from "../../../../kernel/core/page-in-rust.ts"
import { Kernel, KernelRows } from "../../../kernel/core.ts"
import { P, ProcState } from "../../../../kernel/tables/layout.ts"
import { type Look, lookInRust } from "../../rust/core.ts"
import type { Context } from "../../threads.ts"
import { type HasWords, PAGES_WORKER, processWord } from "../tables.ts"
import { keysOf } from "./letters.ts"
import { actorFor, type Ended, N, numberOf, sizeOf, type TerminalPlan, workersOf } from "./plan.ts"
import { tell } from "./programs.ts"
import { KEYS_AT_ONCE, LEADER, modeOf, ROW, slotOf, tablesOfPage, TERMINAL } from "./tables.ts"

const { G, T } = KernelRows
/** Nobody has to see to anything for the page. */
const NO_NOTES = 0
const LONGEST_LOOK_MS = 100
/**
 * By then everybody is through who can be. It is longer than the page waits for the lock of a Worker that it ends and that has
 * just died with it, see `LOCK_LIMIT_MS` in `burial.ts`.
 */
const GIVES_UP_MS = 15_000
const delay = (ms: number): Promise<void> => new Promise((resolve) => void setTimeout(resolve, ms))

/** Says when it looks, because nothing else tells one look from the next. */
class TellingScreens extends Screens {
  constructor(
    private readonly tells: () => void,
    ...of: ConstructorParameters<typeof Screens>
  ) {
    super(...of)
  }
  override look(): void {
    this.tells()
    super.look()
  }
}

export class Page {
  private readonly kernel: PageOwner
  /** With the core in Rust. */
  private readonly look: Look | undefined
  private readonly undertaker: Undertaker
  private readonly notices: Notices
  private readonly screens: Screens
  private readonly screen: Screen
  private readonly keys = new Keys()
  /** Settled when the last program has closed the terminal, or the page has. */
  private readonly shown: Promise<void>
  private readonly living = new Map<number, number>()
  private readonly burials: Promise<unknown>[] = []
  /** The first error of what `run` does not wait for at that time. */
  private readonly failure = Promise.withResolvers<never>()
  private isShut = false

  constructor(private readonly context: Context<TerminalPlan>) {
    context.beMainThread()
    const { kernel, terminals } = tablesOfPage(context)
    const { wasm } = context
    if (wasm) context.note(N.IN_RUST)
    this.kernel = kernel
    this.look = wasm && lookInRust(kernel, wasm)
    this.undertaker = new Undertaker(kernel)
    this.notices = new Notices(kernel.words)
    this.screens = new TellingScreens(() => context.note(N.LOOKS), terminals, this.notices)
    this.screen = this.screens.attach(TERMINAL, this.keys, true)
    this.shown = this.later(this.show())
    for (let number = 0; number < workersOf(context.plan); number++) this.settle(number)
  }
  /** Bun ends the thread when a promise fails that nobody handles, so the error of this one ends `run`. */
  private later<T>(promise: Promise<T>): Promise<T> {
    promise.catch(this.failure.reject)
    return promise
  }
  private async show(): Promise<void> {
    const { screen, context } = this
    for (let bytes = await screen.read(); bytes; bytes = await screen.read())
      tell(context.note, N.SHOWS, bytes)
    context.note(N.LOOKED)
  }
  /** Its Worker may also end by itself. */
  private settle(number: number): void {
    const actor = actorFor(number)
    this.living.set(number, actor)
    const gone = this.context.gone(actor).then(() => {
      if (this.living.delete(number))
        this.bury(number, () => this.undertaker.find({ number, gone: Promise.resolve() }))
    })
    void this.later(gone)
  }
  private bury(number: number, begin: () => Promise<unknown>): void {
    const { note } = this.context
    note(N.ENDS, number)
    this.burials.push(this.later(begin().then(() => note(N.BURIED, number))))
  }
  private async end({ program, afterMs, marked }: Ended): Promise<void> {
    const { context, living, undertaker } = this
    await delay(afterMs)
    const number = numberOf(context.plan, program)
    const actor = living.get(number)
    if (actor === undefined) return
    living.delete(number)
    const terminate = (): void => context.terminate(actor)
    const target = {
      worker: { terminate } as unknown as Worker,
      number,
      gone: context.gone(actor),
    } satisfies Mortal
    if (!marked) terminate()
    this.bury(number, () => (marked ? undertaker.condemn(target) : undertaker.find(target)))
  }

  private async type(): Promise<void> {
    const { plan } = this.context
    const keys = keysOf(plan)
    for (const [i, { afterMs }] of plan.types.entries()) {
      await delay(afterMs)
      if (this.isShut) return
      this.context.note(N.TYPES, keys[i]!.length)
      this.keys.add(keys[i]!)
      this.screen.typed()
    }
  }
  private async resize(): Promise<void> {
    for (const [i, afterMs] of this.context.plan.sizes.entries()) {
      await delay(afterMs)
      if (this.isShut) return
      this.context.note(N.RESIZES)
      this.screen.resize(...sizeOf(i))
    }
  }
  private async shutEarly(): Promise<void> {
    const { shutsAfterMs } = this.context.plan
    if (shutsAfterMs === undefined) return
    await delay(shutsAfterMs)
    this.shut()
  }
  private shut(): void {
    if (this.isShut) return
    this.isShut = true
    this.context.note(N.SHUTS)
    this.screen.close()
  }

  async run(): Promise<void> {
    await Promise.race([this.untilTheEnd(), this.failure.promise])
  }
  private async untilTheEnd(): Promise<void> {
    const { plan, note } = this.context
    await Promise.all(
      [this.type(), this.resize(), this.shutEarly()].concat(plan.ends.map((end) => this.end(end))),
    )
    if (!this.isShut && !(await this.areOver())) {
      note(N.GIVES_UP)
      this.shut()
    }
    if (!(await this.areOver())) throw new Error("the terminal is shut, and programs go on")
    await this.allBuried()
    if (!this.isShut) await this.looksAtTheEnd()
    await this.shown
    this.shut()
    this.notices.stop()
    await this.endWorkers()
  }
  private async allBuried(): Promise<void> {
    for (let count = -1; count !== this.burials.length;) {
      count = this.burials.length
      await Promise.all(this.burials)
    }
  }
  /**
   * What the page has asked for may still be noted for whoever has the lock, who sees to it after giving that back. If the page
   * gets the lock first, it does so itself. Only a look with the lock tells: whoever has it may have taken the note, and leaves a
   * new one when there are more keys than it looks at in one go.
   *
   * So a note may be there once more for each Worker that comes in between, and for each go that leaves keys. Such a go has done
   * `KEYS_AT_ONCE`, and a key counts at most twice there: when it is looked at, and when an interrupt throws it away. If the note
   * is still there after so many looks, nobody sees to it, and the rule for what is left finds that.
   */
  private async notesAreDone(): Promise<void> {
    const { plan } = this.context
    const keys = keysOf(plan).reduce((count, { length }) => count + length, 0)
    const most = workersOf(plan) + Math.ceil((2 * keys) / KEYS_AT_ONCE)
    for (let i = 0; i <= most; i++) if ((await this.notesWithLock()) === NO_NOTES) return
  }
  private async notesWithLock(): Promise<number> {
    const { kernel, look } = this
    if (kernel instanceof Kernel) return kernel.whenTaken(() => Atomics.load(kernel.words, G.Notes))
    const [notes] = await kernel.whenFree(() => look!(G.Notes, 1))
    return notes!
  }
  /** Reads the terminal's row, which begins at `row` in these words, when nobody is in the middle of a change. */
  private async withRow(read: (tables: HasWords, row: number) => void): Promise<void> {
    const { kernel, look } = this
    if (kernel instanceof Kernel) return void (await kernel.whenTaken(() => read(kernel, ROW)))
    const words = await kernel.whenFree(() => look!(ROW, T.Rules))
    read({ words }, 0)
  }
  /** What the terminal says in the end. With the lock, or somebody may be about to change it. */
  private async looksAtTheEnd(): Promise<void> {
    const { plan, note } = this.context
    await this.notesAreDone()
    await this.withRow(({ words }, row) => {
      note(N.SIZE, words[row + T.Rows], words[row + T.Columns])
      note(N.MODE, modeOf({ words }, row, plan))
      note(N.FRONT, words[row + T.Foreground])
    })
    this.screens.look()
  }
  /** They have nothing more to do, and `settle` buries them. */
  private async endWorkers(): Promise<void> {
    const { plan, gone, terminate } = this.context
    const actors = Array.from({ length: workersOf(plan) }, (_, number) => actorFor(number))
    for (const actor of actors) terminate(actor)
    await Promise.all(actors.map((actor) => gone(actor)))
    await this.allBuried()
    await this.undertaker.find({ number: PAGES_WORKER, gone: Promise.resolve() })
  }
  /** Waits until no process of the shell or its programs is left, or for as long as that may take. */
  private async areOver(): Promise<boolean> {
    const { kernel } = this
    const slots = this.context.plan.groups.map((_, program) => slotOf(program)).concat(LEADER)
    const isOver = (slot: number): boolean =>
      processWord(kernel, slot, P.State) !== (ProcState.Running as number)
    let passed = 0
    for (let ms = 1; passed < GIVES_UP_MS; ms = Math.min(LONGEST_LOOK_MS, ms * 2)) {
      if (slots.every(isOver)) return true
      await delay(ms)
      passed += ms
    }
    return false
  }
}
