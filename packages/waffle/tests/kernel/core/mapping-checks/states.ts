/** What the shared tables may be like while a call is under way: as before it, but for a few words that are named here. Every other
 * word that differs is a mistake, wherever it is. */
import { MAX_MEMORY_MAPS, MEMORY_MAP_BASE, MemoryMap } from "../../../../kernel/tables/regions.ts"
import { type Difference, differentWords, type Tables } from "../../compared-tables.ts"
import { MAX_WORKERS, P, PROC_BASE, W, WORKER_BASE } from "../../../../kernel/tables/layout.ts"
import { PAGE_WORDS } from "../../../../kernel/tables/store.ts"

type Words = readonly (readonly [word: number, value: number])[]
export interface State {
  readonly name: string
  /** What is no longer as before the call. */
  readonly words: Words
  /** These processes are told to look again, or will be. How far that has come makes no difference. */
  readonly wakes?: readonly number[] | undefined
}
export const AS_BEFORE: State = { name: "as before the call", words: [] }

/** More than one page has. */
const MANY = 4 * PAGE_WORDS
const WAKES_OF_WORKER: readonly number[] = [W.Wake, W.Woken, W.Woken + 1]

/** Undoing leaves the fields of a new copy in its row, and nobody reads those of a free one. */
function isLeftOver({ kernel }: Tables, before: Tables, word: number): boolean {
  const at = word - MEMORY_MAP_BASE
  if (at < 0 || at >= MAX_MEMORY_MAPS * MemoryMap.WORDS) return false
  const row = word - (at % MemoryMap.WORDS)
  return kernel[row + MemoryMap.Part] === 0 && before.kernel[row + MemoryMap.Part] === 0
}
function isWakeOf(processes: readonly number[], word: number): boolean {
  if (processes.some((slot) => word === PROC_BASE + slot * P.WORDS + P.Wake)) return true
  const at = word - WORKER_BASE
  return at >= 0 && at < MAX_WORKERS * W.WORDS && WAKES_OF_WORKER.includes(at % W.WORDS)
}
/** What is wrong if this is the state. */
function mistakes(
  now: Tables,
  changed: readonly Difference[],
  { words, wakes }: State,
): readonly string[] {
  const allowed = new Set(words.map(([word]) => word))
  const strange = changed.filter(
    ({ of, word }) => of !== "kernel" || (!allowed.has(word) && !(wakes && isWakeOf(wakes, word))),
  )
  const missing = words.filter(([word, value]) => now.kernel[word] !== value)
  return strange
    .map(({ text }) => text)
    .concat(missing.map(([word, value]) => `word ${word}: ${now.kernel[word]}, not ${value}`))
}
/** Which of the states it is, or what is wrong with the one that is nearest. Two of them can be the same: a Worker that is gone has
 * left a torn memory behind also where the call was not to tear it. */
export function stateOf(
  now: Tables,
  before: Tables,
  states: readonly State[],
): { readonly names: readonly string[]; readonly wrong: readonly string[] } {
  const changed = differentWords(now, before, true, MANY).filter(
    ({ of, word }) => of !== "kernel" || !isLeftOver(now, before, word),
  )
  const tried = states.map((state) => ({ name: state.name, wrong: mistakes(now, changed, state) }))
  const names = tried.filter(({ wrong }) => wrong.length === 0).map(({ name }) => name)
  if (names.length > 0) return { names, wrong: [] }
  const [nearest] = tried.toSorted((a, b) => a.wrong.length - b.wrong.length)
  return { names, wrong: (nearest?.wrong ?? []).map((text) => `not ${nearest?.name}: ${text}`) }
}

/** Bytes of pages that differ, but for those of `page`. */
export function strayBytes(now: Tables, before: Tables, page: number): readonly string[] {
  const first = now.at.page
  const target = first + page * PAGE_WORDS
  return differentWords(now, before, true, MANY)
    .filter(({ of, word }) => of === "store" && word >= first)
    .filter(({ word }) => word < target || word >= target + PAGE_WORDS)
    .map(({ text }) => `bytes that are not to be saved: ${text}`)
}
