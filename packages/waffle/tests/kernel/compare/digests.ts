/**
 * The complete half of a written answer. The lines in the other files of `answers/` are for a reader, and leave things out. Here is
 * each word by which `differences` tells two systems apart, and nothing says which of them matter. Each moment of a case has a digest for
 * each part of the system in which it isn't like the moment before. `answers/digests.txt` has them.
 */
import { comparedWords, nextDifference, type Tables } from "../compared-tables.ts"
import { notAsWritten } from "./answers.ts"
import { digestOfWords, lettersOf, mixed, sumOfText } from "./look/bytes.ts"
import { Fields, type Named } from "./look/fields.ts"
import type { Answer, Program } from "./program.ts"
import { type Left, leftIn, placeInBlocks, type Seen, type Side, WAYS } from "./side.ts"

/** The parts of a system, and what a call did for its program. */
const Part = {
  CALLS: "calls",
  MEMORY: "memory",
  FILES: "files",
  NAMES: "names",
  PROCESSES: "processes",
  PIPES: "pipes",
  TERMINALS: "terminals",
  NOTICES: "notices",
  WOKEN: "woken",
  REST: "rest",
} as const
type PartName = (typeof Part)[keyof typeof Part]
/** By the names in `look/fields.ts`. A table that isn't here belongs to the rest. */
const TABLES: Readonly<Partial<Record<PartName, readonly string[]>>> = {
  [Part.FILES]: ["file", "volume", "store", "inode", "handle", "page", "bytes of page"],
  [Part.NAMES]: ["bucket", "name", "removed name"],
  [Part.PROCESSES]: ["process", "memory", "worker", "what a Worker knows", "queue"].concat([
    "command",
    "app",
    "process file",
    "process files",
  ]),
  [Part.PIPES]: ["pipe", "ring", "block", "FIFO", "socket", "network"],
  [Part.TERMINALS]: ["terminal"],
  [Part.NOTICES]: [
    "eventfd",
    "timerfd",
    "signalfd",
    "epoll",
    "watch",
    "watching",
    "inotify",
  ].concat(["watches by file", "watch on a file"]),
}
const PART_OF: ReadonlyMap<string, PartName> = new Map(
  Object.entries(TABLES).flatMap(([part, tables]) =>
    tables.map((table) => [table, part as PartName] as const),
  ),
)

/** What is compared at one moment. Whatever isn't, is 0 or not there. */
export interface State {
  readonly tables: Tables
  readonly memory: Int32Array
  readonly blocks: Int32Array
  readonly onTerminals: Int32Array
  readonly calls: readonly string[]
  readonly woken: readonly string[]
}
const NO_WORDS = new Int32Array(0)
/** It takes the place of `room`, if there is one. */
export function stateOf(
  { tables, memory, blocks, woken, hasChanged }: Seen,
  calls: readonly string[] = [],
  room?: State,
): State {
  return {
    tables: comparedWords(tables, false, room?.tables),
    memory,
    blocks,
    onTerminals: NO_WORDS,
    calls,
    woken: woken.map((slot) => `thread ${slot}`).concat(hasChanged ? "the disk" : []),
  }
}
/** After a stop there is less to compare: no undo puts back a program's memory or what was in a pipe. */
export const stateLeft = ({ tables, onTerminals }: Left, room?: State): State => ({
  tables: comparedWords(tables, true, room?.tables),
  memory: NO_WORDS,
  blocks: NO_WORDS,
  onTerminals,
  calls: [],
  woken: [],
})
/** A system as it is, and as a Worker should leave it that ends then. */
export interface Both {
  readonly now: State
  readonly left: State
}
/** `calls` are those that the program has made. The tables of `seen` are no longer whole then. */
export const statesOf = (seen: Seen, side: Side, calls: readonly string[] = []): Both => ({
  now: stateOf(seen, calls),
  left: stateLeft(leftIn(seen.tables, side.onTerminals())),
})
/** Before there is anything. */
const nothingLike = ({ tables }: State): State => ({
  tables: {
    at: tables.at,
    kernel: new Int32Array(tables.kernel.length),
    store: new Int32Array(tables.store.length),
    watches: [],
  },
  memory: NO_WORDS,
  blocks: NO_WORDS,
  onTerminals: NO_WORDS,
  calls: [],
  woken: [],
})
/** A call that a program has made, and all of its memory then, because the next one may write over that. */
export const callMade = (
  name: string,
  answer: Answer,
  { memory }: Pick<Program, "memory">,
): string =>
  `${name} ${answer}, and then the memory is #${digestOfWords(new Int32Array(memory.buffer))}`

/** What is unlike in one part. */
export interface Unlike {
  readonly part: string
  readonly digest: string
  /** Some of the words, for somebody who asks why it is another digest. */
  readonly words: readonly string[]
}
/** So many words are told of a part. */
const MOST_WORDS = 8
class Digest {
  private sum = 0
  private count = 0
  private readonly words: string[] = []
  /** The order doesn't matter, because each says where it is. */
  add(sum: number, text: () => string): void {
    this.sum = (this.sum + sum) | 0
    if (this.count++ < MOST_WORDS) this.words.push(text())
  }
  of(part: string): Unlike {
    const more = this.count - MOST_WORDS
    const words = more > 0 ? this.words.concat(`and ${more} more`) : this.words
    return { part, digest: lettersOf(this.sum), words }
  }
}
const nameSums = new Map<string, number>()
function sumOfName(name: string): number {
  const known = nameSums.get(name) ?? sumOfText(name)
  nameSums.set(name, known)
  return known
}
type Place = Pick<Named, "table" | "row" | "field" | "place">
class Difference {
  private readonly parts = new Map<PartName, Digest>()
  private digest(part: PartName): Digest {
    const digest = this.parts.get(part) ?? new Digest()
    this.parts.set(part, digest)
    return digest
  }
  /** Each word that isn't the same. The end of the shorter one is like zeros. */
  words(
    before: Int32Array,
    now: Int32Array,
    nameOf: (word: number) => Place,
    part?: PartName,
  ): void {
    const length = Math.max(before.length, now.length)
    const [one, two] = [before, now].map((words) => withLength(words, length)) as [
      Int32Array,
      Int32Array,
    ]
    const next = (from: number): number => nextDifference(one, two, from, length)
    for (let word = next(0); word < length; word = next(word + 1)) {
      const { table, row, field, place } = nameOf(word)
      const [was, is] = [one[word]!, two[word]!]
      const sum = [row, place, was, is].reduce(mixed, sumOfName(`${table} ${field}`))
      const digest = this.digest(part ?? PART_OF.get(table) ?? Part.REST)
      digest.add(sum, () => `${table} ${row} ${field} ${place}: ${was} → ${is}`)
    }
  }
  texts(before: readonly string[], now: readonly string[], part: PartName): void {
    for (let at = 0; at < Math.max(before.length, now.length); at++) {
      const [was, is] = [before[at] ?? "", now[at] ?? ""]
      if (was !== is)
        this.digest(part).add(sumOfText(`${at} ${was} → ${is}`), () => is || `no ${was}`)
    }
  }
  /** Always in the same order. */
  all(): readonly Unlike[] {
    return Object.values(Part).flatMap((part) => this.parts.get(part)?.of(part) ?? [])
  }
}
function withLength(words: Int32Array, length: number): Int32Array {
  if (words.length === length) return words
  const longer = new Int32Array(length)
  longer.set(words)
  return longer
}
/** All that is in the one and not in the other. */
export function unlikeIn(before: State, now: State): readonly Unlike[] {
  const difference = new Difference()
  const { at, kernel, store, watches } = now.tables
  const fields = new Fields(at)
  difference.words(before.tables.kernel, kernel, (word) => fields.at("kernel", kernel, word))
  difference.words(before.tables.store, store, (word) => fields.at("store", store, word))
  const blocks = Math.max(before.tables.watches.length, watches.length)
  for (let block = 0; block < blocks; block++) {
    const [was, is] = [before.tables.watches[block] ?? NO_WORDS, watches[block] ?? NO_WORDS]
    difference.words(was, is, (word) => fields.at("watches", is, word, block))
  }
  const inMemory = (word: number): Place => ({
    table: "memory",
    row: 0,
    field: "word",
    place: word,
  })
  difference.words(before.memory, now.memory, inMemory, Part.MEMORY)
  difference.words(before.blocks, now.blocks, (word) => ({
    field: "word",
    ...placeInBlocks(at, word),
  }))
  const typed = (word: number): Place => ({
    table: "terminals",
    row: 0,
    field: "byte",
    place: word,
  })
  difference.words(before.onTerminals, now.onTerminals, typed, Part.TERMINALS)
  difference.texts(before.calls, now.calls, Part.CALLS)
  difference.texts(before.woken, now.woken, Part.WOKEN)
  return difference.all()
}

/** Whether more is unlike than what the calls answered. */
export const isChanged = (unlike: readonly Unlike[]): boolean =>
  unlike.some(({ part }) => part !== Part.CALLS)

/** Something that is looked at, and what is unlike then. */
export interface Moment {
  readonly name: string
  readonly unlike: readonly Unlike[]
}
/** All moments of one way in which a case runs. */
export interface OfWay {
  readonly way: string
  readonly moments: readonly Moment[]
  /** Then nobody has compared what is there after a stop between two steps. */
  readonly isInPieces?: boolean
}
/** The world as it is before any preparation. */
export const beginning = (way: string, { now }: Both): Moment => ({
  name: nameOfWay(way),
  unlike: unlikeIn(nothingLike(now), now),
})
const nameOfWay = (way: string): string => (way === "" ? "as it is" : way)
/** What the moments of a way are called. After a stop somebody else has looked after the Worker that ended. */
export const Name = {
  BEFORE: "before",
  AFTER: "after",
  STOPPED_BEFORE: "stopped before",
  STOPPED_AFTER: "stopped after",
  STOPPED_BETWEEN: "stopped between",
} as const

const [NOTHING, COMMA, MARK, SAYS] = ["nothing", ", ", " #", ": "] as const
const textOf = (unlike: readonly Unlike[] = []): string =>
  unlike.map(({ part, digest }) => part + MARK + digest).join(COMMA) || NOTHING
const lineOf = (name: string, text: string): string => name + SAYS + text
const inWay = (way: string, name: string): string => (way === "" ? name : way + COMMA + name)
/** What a run has left out. */
const Limit = { WAYS: "runs only", STOPS: "stopped between" } as const
const isLimit = (line: string): boolean =>
  Object.values(Limit).some((limit) => line.startsWith(limit + SAYS))
/** Without such a line the case has run in every way, and each stop was compared. A case that suddenly does less has to say so. */
function limitsOf(ways: readonly OfWay[]): string[] {
  const names = ways.map(({ way }) => way)
  const isAll = names.join() === WAYS.map(({ name }) => name).join()
  const limits = isAll ? [] : [lineOf(Limit.WAYS, names.map(nameOfWay).join(" and ") || "never")]
  const isInPieces = ways.some((one) => one.isInPieces)
  return limits.concat(isInPieces ? lineOf(Limit.STOPS, "not compared") : [])
}
/** One for each moment at which something is unlike. The other ways have only what isn't as in the first one. */
export function linesOfWays(ways: readonly OfWay[]): string[] {
  const [first, ...others] = ways
  const texts = (moments: readonly Moment[]): ReadonlyMap<string, string> =>
    new Map(moments.map(({ name, unlike }) => [name, textOf(unlike)]))
  const plain = texts(first?.moments ?? [])
  const lines = Array.from(plain)
    .filter(([, text]) => text !== NOTHING)
    .map(([name, text]) => lineOf(name, text))
  const more = others.flatMap(({ way, moments }) => {
    const own = texts(moments)
    return allOf(plain.keys(), own.keys())
      .map((name) => [name, own.get(name) ?? NOTHING] as const)
      .filter(([name, text]) => text !== (plain.get(name) ?? NOTHING))
      .map(([name, text]) => lineOf(inWay(way, name), text))
  })
  return limitsOf(ways).concat(lines, more)
}
export const linesOfBeginnings = (beginnings: readonly Moment[]): string[] =>
  beginnings.map(({ name, unlike }) => lineOf(name, textOf(unlike)))
const allOf = (one: Iterable<string>, two: Iterable<string>): readonly string[] =>
  Array.from(new Set(Array.from(one).concat(Array.from(two))))

/** The written lines have to be exactly these. What `tell` says of parts and words only explains it, and may miss a line. */
function unlessWritten(
  written: readonly string[] | undefined,
  lines: readonly string[],
  tell: () => readonly string[],
): readonly string[] {
  const unlike = notAsWritten(written, lines)
  if (unlike.length === 0) return unlike
  const told = tell()
  return told.length > 0 ? told : unlike
}
/** The parts that aren't as they were written, and what is in them now. */
function unlikeWritten(
  name: string,
  written: string | undefined,
  now: readonly Unlike[],
): string[] {
  const parts = (text: string): ReadonlyMap<string, string> =>
    new Map(
      text === NOTHING ? [] : text.split(COMMA).map((one) => one.split(MARK) as [string, string]),
    )
  const [was, is] = [parts(written ?? NOTHING), parts(textOf(now))]
  return allOf(was.keys(), is.keys())
    .filter((part) => was.get(part) !== is.get(part))
    .flatMap((part) => {
      const [digest, expected] = [is, was].map((all) => all.get(part) ?? "nothing new")
      const words = now.find((one) => one.part === part)?.words ?? []
      return [`${name}, ${part}: ${digest}, and written is ${expected}`].concat(
        words.map((word) => `  ${word}`),
      )
    })
}
const textsIn = (lines: readonly string[]): ReadonlyMap<string, string> =>
  new Map(lines.map((line) => line.split(SAYS) as [string, string]))
export const notAsDigested = (
  written: readonly string[] | undefined,
  ways: readonly OfWay[],
): readonly string[] => unlessWritten(written, linesOfWays(ways), () => unlikeInWays(written, ways))
function unlikeInWays(written: readonly string[] = [], ways: readonly OfWay[]): string[] {
  const limits = notAsWritten(written.filter(isLimit), limitsOf(ways))
  const texts = textsIn(written.filter((line) => !isLimit(line)))
  const isOfWay = (name: string): boolean => name.includes(COMMA)
  const plain = Array.from(texts.keys()).filter((name) => !isOfWay(name))
  const parts = ways.flatMap(({ way, moments }, i) => {
    const prefix = i === 0 ? "" : way
    const own = Array.from(texts.keys())
      .filter((name) => isOfWay(name) && name.startsWith(prefix + COMMA))
      .map((name) => name.slice(prefix.length + COMMA.length))
    const names = allOf(
      moments.map(({ name }) => name),
      plain.concat(own),
    )
    return names.flatMap((name) => {
      const now = moments.find((moment) => moment.name === name)?.unlike ?? []
      const label = inWay(prefix, name)
      return unlikeWritten(label, texts.get(label) ?? texts.get(name), now)
    })
  })
  return limits.concat(parts)
}
/** The same for the world with which each case begins. */
export const notAsBegun = (
  written: readonly string[] | undefined,
  beginnings: readonly Moment[],
): readonly string[] =>
  unlessWritten(written, linesOfBeginnings(beginnings), () => unlikeAtFirst(written, beginnings))
function unlikeAtFirst(written: readonly string[] = [], beginnings: readonly Moment[]): string[] {
  const texts = textsIn(written)
  return beginnings.flatMap(({ name, unlike }) =>
    unlikeWritten(`the world ${name}`, texts.get(name), unlike),
  )
}
