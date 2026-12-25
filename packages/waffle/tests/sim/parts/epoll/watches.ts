/** What is always true of the tables of `epoll`, read from the words themselves. */
import { KernelRows, ModuleRows } from "../../../kernel/core.ts"

const { F, FILE_BASE } = KernelRows
const {
  Epoll: E,
  EPOLL_BASE,
  Link,
  LINKS,
  MAX_EPOLLS,
  MAX_WATCHES,
  Watch: W,
  WATCH_BASE,
} = ModuleRows
const NOBODY = 0

const rowOf = (watch: number): number => WATCH_BASE + (watch - 1) * W.WORDS
const linksOf = (watch: number): readonly number[] =>
  Array.from({ length: LINKS }, (_, i) => rowOf(watch) + W.Links + i * Link.WORDS)

interface Neighbours {
  readonly next: number
  readonly previous: number
}
/** Watches that are on a list in fact, and the neighbours that each of them notes. */
interface List {
  readonly name: string
  readonly first: number
  readonly members: readonly number[]
  neighboursOf(watch: number): Neighbours
}

class Tables {
  readonly wrong: string[] = []
  private readonly used: readonly number[]
  constructor(private readonly words: Int32Array) {
    const all = Array.from({ length: MAX_WATCHES }, (_, i) => i + 1)
    this.used = all.filter((watch) => words[rowOf(watch) + W.Epoll] !== 0)
  }
  /** Goes from the first to the last one, and answers them. */
  private walk({ name, first, members, neighboursOf }: List): readonly number[] {
    const found: number[] = []
    for (let watch = first; watch !== NOBODY;) {
      const isStranger = !members.includes(watch)
      if (isStranger || found.includes(watch)) {
        this.wrong.push(
          `${name} leads to watch ${watch}, which is ${isStranger ? "not on it" : "there twice"}`,
        )
        return found
      }
      const { next, previous } = neighboursOf(watch)
      const before = found.at(-1) ?? NOBODY
      if (previous !== before)
        this.wrong.push(`${name}: watch ${watch} comes after ${before} and says after ${previous}`)
      found.push(watch)
      watch = next
    }
    for (const watch of members)
      if (!found.includes(watch)) this.wrong.push(`watch ${watch} is not on ${name}`)
    return found
  }
  /** The lists of files, on which watches stay for as long as they are there. */
  checkFiles(): void {
    const { words } = this
    const places = this.used.flatMap((watch) => linksOf(watch).map((at) => ({ watch, at })))
    const heads = Map.groupBy(places, ({ at }) => words[at + Link.Head]!)
    heads.delete(NOBODY)
    for (const [head, there] of heads) {
      const places = new Map(there.map(({ watch, at }) => [watch, at]))
      this.walk({
        name: `the list at ${head}`,
        first: words[head]!,
        members: Array.from(places.keys()),
        neighboursOf: (watch) => ({
          next: words[places.get(watch)! + Link.Next]!,
          previous: words[places.get(watch)! + Link.Previous]!,
        }),
      })
    }
    const files = Map.groupBy(this.used, (watch) => words[rowOf(watch) + W.File]!)
    for (const [file, { length }] of files) {
      const row = FILE_BASE + file * F.WORDS
      if (words[row + F.Refs] === 0) this.wrong.push(`file ${file} is free and watched`)
      if (words[row + F.Watches] !== length)
        this.wrong.push(`file ${file} counts ${words[row + F.Watches]} watches of ${length}`)
    }
  }
  checkEpoll(epoll: number): void {
    const { words, wrong } = this
    const row = EPOLL_BASE + epoll * E.WORDS
    const own = this.used.filter((watch) => words[rowOf(watch) + W.Epoll] === epoll + 1)
    if (words[row + E.State] === 0) {
      if (own.length > 0) wrong.push(`epoll ${epoll} is free and has ${own.length} watches`)
      return
    }
    if (words[row + E.Count] !== own.length)
      wrong.push(`epoll ${epoll} counts ${words[row + E.Count]} watches of ${own.length}`)
    const ready = this.walk({
      name: `the news of epoll ${epoll}`,
      first: words[row + E.FirstReady]!,
      members: own.filter((watch) => words[rowOf(watch) + W.IsReady] !== 0),
      neighboursOf: (watch) => ({
        next: words[rowOf(watch) + W.NextReady]!,
        previous: words[rowOf(watch) + W.PreviousReady]!,
      }),
    })
    if (words[row + E.LastReady] !== (ready.at(-1) ?? NOBODY))
      wrong.push(`epoll ${epoll} has watch ${words[row + E.LastReady]} as the last with news`)
  }
}

export function brokenEpolls(words: Int32Array): readonly string[] {
  const tables = new Tables(words)
  tables.checkFiles()
  for (let epoll = 0; epoll < MAX_EPOLLS; epoll++) tables.checkEpoll(epoll)
  return tables.wrong
}
