/** A small lock on one word. Several threads add to a number under it, and one of them frees the lock of a thread that ended. */
import {
  type Context,
  type Finished,
  Happened,
  type Rules,
  type Subject,
  type Watching,
} from "../../threads/subject.ts"

export interface GatePlan {
  /** How many additions each actor makes, after the first one, which only frees the lock of whoever ended. */
  readonly adds: readonly number[]
  /** Whether the last actor may end by itself. */
  readonly isMortal: boolean
}
enum Word {
  /** The actor that is inside, or nobody. */
  HOLDER,
  SLEEPERS,
  SUM,
  COUNT,
}
enum Said {
  ENTERED,
  FREED_FOR_ANOTHER,
  SLEPT,
}
const NOBODY = 0
const SPINS = 3
const KEEPER = 0

function enter(words: Int32Array, me: number): void {
  for (let i = 0; i < SPINS; i++)
    if (Atomics.compareExchange(words, Word.HOLDER, NOBODY, me) === NOBODY) return
  Atomics.add(words, Word.SLEEPERS, 1)
  for (;;) {
    const holder = Atomics.compareExchange(words, Word.HOLDER, NOBODY, me)
    if (holder === NOBODY) break
    Atomics.wait(words, Word.HOLDER, holder)
  }
  Atomics.sub(words, Word.SLEEPERS, 1)
}
function leave(words: Int32Array, me: number): void {
  if (Atomics.compareExchange(words, Word.HOLDER, me, NOBODY) !== me) return
  if (Atomics.load(words, Word.SLEEPERS) > 0) Atomics.notify(words, Word.HOLDER, 1)
}
async function keep(context: Context<GatePlan>, words: Int32Array): Promise<void> {
  const { plan, gone, note, receive } = context
  if (!plan.isMortal) return
  const mortal = plan.adds.length
  const survives = new Promise<boolean>((resolve) => receive(() => resolve(true)))
  if (await Promise.race([gone(mortal), survives])) return
  // It may have been about to sleep or to leave, and nobody else would wake the next one.
  if (Atomics.load(words, Word.HOLDER) === mortal) note(Said.FREED_FOR_ANOTHER)
  leave(words, mortal)
  Atomics.notify(words, Word.HOLDER, 1)
}
export const subject: Subject<GatePlan> = {
  sizes: [Word.COUNT * Int32Array.BYTES_PER_ELEMENT],
  act(context) {
    const { me, plan, memories, post } = context
    const words = new Int32Array(memories[0]!)
    if (me === KEEPER) return keep(context, words)
    for (let i = 0; i < plan.adds[me - 1]!; i++) {
      enter(words, me)
      words[Word.SUM]! += 1
      leave(words, me)
    }
    if (plan.isMortal && me === plan.adds.length) post(KEEPER, "through")
  },
  watch: ({ note }: Watching) => ({
    changed(address, old, now) {
      if (address === Word.HOLDER && now !== NOBODY) note(Said.ENTERED, old)
    },
    sleeps: () => note(Said.SLEPT),
    wakes() {},
  }),
  check(rules, { plan, memories, notes }: Finished<GatePlan>) {
    const words = new Int32Array(memories[0]!)
    const entered = notes.filter(({ kind }) => kind === Said.ENTERED)
    const isAlone = entered.every(({ a }) => a === NOBODY)
    rules.always("gate.alone", isAlone, "somebody came in while another one was inside")
    const least = plan.adds.reduce((sum, adds, i) => (hasDied(i + 1) ? sum : sum + adds), 0)
    const sum = words[Word.SUM]!
    const isWhole = sum >= least && sum <= entered.length
    rules.always("gate.sum", isWhole, "an addition was lost", `${sum} instead of ${least}`)
    meet(rules, "gate.slept", Said.SLEPT)
    meet(rules, "gate.freed-for-another", Said.FREED_FOR_ANOTHER)

    function hasDied(actor: number): boolean {
      return notes.some((note) => note.kind === Happened.DIED && note.actor === actor)
    }
    function meet(to: Rules, name: string, kind: Said): void {
      if (notes.some((note) => note.kind === kind)) to.sometimes(name)
    }
  },
  nameOf: (_memory, address) => Word[address] ?? String(address),
  noteOf: (kind) => Said[kind]!,
}
