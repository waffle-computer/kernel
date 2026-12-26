/** Two actors whose accesses are in WebAssembly. Each writes down what it saw. */
import type { Context, Subject } from "../../threads/subject.ts"
import type { Stepped } from "./stepped-module.ts"

export const Scene = {
  ADD: "add",
  ADD_AT_ONCE: "add at once",
  STORED: "stored",
  QUIET: "quiet",
  WAKE: "wake",
  WAIT: "wait",
  TERMINATE: "terminate",
  HALVES: "halves",
  OVERLAP: "overlap",
  LATE: "late",
  ODD: "odd",
  OUTSIDE: "outside",
  CUT_OFF: "cut off",
  SET_UP: "set up",
} as const
export type Scene = (typeof Scene)[keyof typeof Scene]
export interface SteppedPlan {
  readonly scene: Scene
}
/** How often two actors do something at the same time. */
export const TIMES = 10
/** What the `Watch` notes: a plain store, and an atomic change. */
export const [STORED, CHANGED] = [100, 101] as const
/** What the module was told of itself. */
export const ANSWER = 102

const [WORD, SIZE] = [4, 64] as const
/** Plain accesses to this word are no steps. */
const QUIET = SIZE - 1
/** Only this word and the next ones are watched. */
const [WATCHED, END_OF_WATCHED] = [8, 16] as const
/** Of a copy or a fill. */
const [LONG, LONG_WORDS] = [16, 32] as const
/** A shorter fill has these words, and a copy of them comes behind it. */
const [FILLED, COPIED, SHORT_WORDS] = [LONG, LONG + 8, 8] as const
/** A copy whose bytes begin and end in the middle of a word, from the first place to the second one. */
const [ODD_FROM, ODD_TO, ODD_BYTES] = [LONG * WORD + 1, (LONG + 8) * WORD + 2, 13] as const
const PAGE_BYTES = 65_536
/** What whoever looks on finds half done. */
export const [HALF_A_FILL, HALF_A_COPY] = [1, 2] as const
const LONG_MS = 1000

type Play = (
  context: Context<SteppedPlan>,
  code: Stepped,
  words: Int32Array,
) => void | Promise<void>
const later = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const nothing = (): void => {}
/** Both do this. The first one sees what came of it, once the other one is through too. */
async function addAll(
  { me, note, post, receive }: Context<SteppedPlan>,
  words: Int32Array,
  add: () => unknown,
): Promise<void> {
  const isThrough = new Promise<void>((resolve) => receive(() => resolve()))
  for (let i = 0; i < TIMES; i++) add()
  if (me === 1) return post(0, "through")
  await isThrough
  note(words[0]!)
}
const addPlainly: Play = (context, code, words) => addAll(context, words, () => code.add(0))
const addAtOnce: Play = (context, code, words) => addAll(context, words, () => code.add_at_once(0))
const first: Readonly<Record<Scene, Play>> = {
  [Scene.ADD]: addPlainly,
  [Scene.ADD_AT_ONCE]: addAtOnce,
  [Scene.STORED]({ wasm, note }, code) {
    note(ANSWER, wasm!.numbers.answer)
    const at = WATCHED * WORD
    code.add(at)
    code.add_at_once(at)
    // The second byte of the word.
    code.store_byte(at + 1, 1)
    // The same once more changes nothing.
    code.store_byte(at + 1, 1)
    code.fill(at + WORD, 1, 2 * WORD)
    code.copy(at, at + WORD, WORD)
  },
  /** The other one sees both words change at once. */
  [Scene.QUIET](_context, code) {
    for (let i = 0; i < TIMES; i++) code.add(QUIET * WORD)
  },
  [Scene.WAKE]({ note }, code, words) {
    // Until the other one sleeps.
    for (let i = 0; i < SIZE; i++) Atomics.load(words, 1)
    code.add_at_once(0)
    note(code.wake(0, 1))
  },
  [Scene.WAIT](_context, code) {
    code.wait(0, 0)
  },
  async [Scene.TERMINATE]({ note, terminate, gone }, _code, words) {
    await later(0)
    terminate(1)
    await gone(1)
    const long = Array.from({ length: LONG_WORDS }, (_, i) => words[LONG + i]!)
    await later(LONG_MS)
    const isSame = long.every((word, i) => word === words[LONG + i])
    note(Number(isSame), new Set(long).size)
  },
  [Scene.HALVES](_context, code) {
    const bytes = SHORT_WORDS * WORD
    code.fill(FILLED * WORD, 1, bytes)
    code.copy(COPIED * WORD, FILLED * WORD, bytes)
  },
  /** One word up, and the same down again. Each notes how many words are wrong. */
  [Scene.OVERLAP]({ note }, code, words) {
    const last = LONG_WORDS - 1
    const wrong = (right: (i: number) => number): number =>
      Array.from({ length: LONG_WORDS }, (_, i) => i).filter((i) => words[LONG + i] !== right(i))
        .length
    for (let i = 0; i < LONG_WORDS; i++) words[LONG + i] = i
    code.copy((LONG + 1) * WORD, LONG * WORD, last * WORD)
    note(wrong((i) => Math.max(i - 1, 0)))
    code.copy(LONG * WORD, (LONG + 1) * WORD, last * WORD)
    note(wrong((i) => Math.min(i, last - 1)))
  },
  /** Notes the word that the other one may have stored right before the copy. */
  [Scene.LATE]({ note }, code, words) {
    code.add_at_once(0)
    code.copy((LONG + 1) * WORD, LONG * WORD, SHORT_WORDS * WORD)
    note(words[LONG + 1]!)
  },
  /** Notes how many bytes are wrong, also beside the copy. */
  [Scene.ODD]({ note }, code, words) {
    const bytes = new Uint8Array(words.buffer)
    for (let i = 0; i < ODD_BYTES; i++) bytes[ODD_FROM + i] = i + 1
    code.copy(ODD_TO, ODD_FROM, ODD_BYTES)
    const right = (i: number): number => (i < 0 || i >= ODD_BYTES ? 0 : i + 1)
    const places = Array.from({ length: ODD_BYTES + 2 * WORD }, (_, i) => i - WORD)
    note(places.filter((i) => bytes[ODD_TO + i] !== right(i)).length)
  },
  [Scene.OUTSIDE](_context, code) {
    code.copy(0, WORD, PAGE_BYTES)
  },
  [Scene.CUT_OFF]({ note, cutOff, wasCutOff }, code, words) {
    // Before the store of its second addition.
    cutOff(3)
    try {
      for (;;) code.add(0)
    } catch (error) {
      note(Number(wasCutOff(error)), words[0]!)
    }
    code.add(0)
    note(2, words[0]!)
  },
  [Scene.SET_UP]: ({ note }, _code, words) => note(words[0]!),
}
const second: Readonly<Partial<Record<Scene, Play>>> = {
  [Scene.ADD]: addPlainly,
  [Scene.ADD_AT_ONCE]: addAtOnce,
  [Scene.QUIET]({ note }, _code, words) {
    for (let i = 0; i < TIMES; i++) note(words[QUIET]! % TIMES)
  },
  [Scene.WAKE]({ note }, _code, words) {
    note(Atomics.wait(words, 0, 0, LONG_MS) === "timed-out" ? 0 : 2)
  },
  /** The first word is there before the last one only if somebody looks in the middle. */
  [Scene.HALVES]({ note }, _code, words) {
    for (let i = 0; i < TIMES; i++) {
      if (words[FILLED]! !== 0 && words[FILLED + SHORT_WORDS - 1]! === 0) note(HALF_A_FILL)
      if (words[COPIED]! !== 0 && words[COPIED + SHORT_WORDS - 1]! === 0) note(HALF_A_COPY)
    }
  },
  [Scene.LATE](_context, _code, words) {
    for (let i = 0; i < TIMES; i++) if (Atomics.load(words, 0) === 1) words[LONG] = 1
  },
  [Scene.TERMINATE](_context, code) {
    for (let value = 1; ; value++) {
      code.fill(LONG * WORD, value & 0x7f, LONG_WORDS * WORD)
      // In some orders only an atomic access lets the other one go on.
      code.add_at_once(0)
    }
  },
}

export const subject: Subject<SteppedPlan> = {
  sizes: [SIZE * WORD],
  setUp(_memories, { scene }, alone) {
    if (scene !== Scene.SET_UP) return
    const { memory, modules } = alone!
    const imports = { kernel: { memory } }
    const code = new WebAssembly.Instance(modules.stepped!, imports).exports as unknown as Stepped
    for (let i = 0; i < TIMES; i++) code.add(0)
  },
  act(context) {
    const { wasm, me, plan, memories } = context
    const { memory, codes } = wasm!
    const { module, sim } = codes.stepped!
    const imports = { kernel: { memory }, sim }
    const code = new WebAssembly.Instance(module, imports).exports as unknown as Stepped
    const play = (me === 0 ? first : second)[plan.scene] ?? nothing
    return play(context, code, new Int32Array(memories[0]!))
  },
  check: nothing,
  isQuiet: (_memory, address) => address === QUIET,
  watch({ note }) {
    const isWatched = (address: number): boolean => address >= WATCHED && address < END_OF_WATCHED
    return {
      stored(address, old, now) {
        if (isWatched(address)) note(STORED, address - WATCHED, old, now)
      },
      changed(address, old, now) {
        if (isWatched(address)) note(CHANGED, address - WATCHED, old, now)
      },
      sleeps: nothing,
      wakes: nothing,
    }
  },
}
