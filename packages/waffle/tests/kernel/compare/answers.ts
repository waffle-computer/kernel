/**
 * The written answers of the cases, a file for each group in `answers/`. The name of a case is a line of its own, and what it shows
 * is below that, two letters further in. What is known about Linux comes last. No test writes here. `write-answers.ts` does, and
 * whoever calls that reads the diff.
 */
import { CASES, GROUPS } from "./cases.ts"
import { isAboutLinux } from "./linux/about.ts"

export interface Written {
  readonly lines: readonly string[]
  /** As `linux/about.ts` says it. Without a line Linux has done the same. */
  readonly linux: readonly string[]
}
export type Answers = ReadonlyMap<string, Written>
/** The lines of `digests.ts`, by the name of the case. */
export type Digests = ReadonlyMap<string, readonly string[]>
const INDENT = "  "
const HEAD =
  "# Written by `bun tests/kernel/compare/write-answers.ts`. Read each line that it has changed: is it what the case should show?"

export const answersFile = (group: string): URL => new URL(`answers/${group}.txt`, import.meta.url)
/** Of two with one name nobody would read the first. */
function withNames<T>(all: Iterable<readonly [string, T]>): Map<string, T> {
  const found = new Map<string, T>()
  for (const [name, what] of all) {
    if (found.has(name)) throw new Error(`"${name}" is written twice`)
    found.set(name, what)
  }
  return found
}
export function parseAnswers(text: string): Answers {
  const answers: [string, string[]][] = []
  for (const line of text.split("\n")) {
    if (line === "" || line.startsWith("#")) continue
    if (!line.startsWith(INDENT)) answers.push([line, []])
    else answers.at(-1)![1].push(line.slice(INDENT.length))
  }
  return withNames(answers.map(([name, all]) => [name, partsOf(all)]))
}
function partsOf(all: readonly string[]): Written {
  const first = all.findIndex(isAboutLinux)
  return first < 0
    ? { lines: all, linux: [] }
    : { lines: all.slice(0, first), linux: all.slice(first) }
}
/** In the order of the cases. */
export function formatAnswers(group: string, answers: Answers): string {
  const lines = Array.from(answers, ([name, one]) => [name, one.lines.concat(one.linux)] as const)
  return textOf(HEAD, Object.keys(GROUPS[group]!), new Map(lines))
}
function textOf(
  head: string,
  names: readonly string[],
  all: ReadonlyMap<string, readonly string[]>,
): string {
  const blocks = names
    .filter((name) => all.has(name))
    .map((name) => [name].concat(all.get(name)!.map((line) => INDENT + line)).join("\n"))
  return `${[head].concat(blocks).join("\n\n")}\n`
}
export async function readAnswers(): Promise<Answers> {
  const files = Object.keys(GROUPS).map((group) => Bun.file(answersFile(group)))
  const texts = await Promise.all(
    files.map(async (file) => ((await file.exists()) ? file.text() : "")),
  )
  return withNames(texts.flatMap((text) => Array.from(parseAnswers(text))))
}
/** The name of the first ones there. All others are those of the cases. */
export const BEGINNING = "every case begins with"
export const DIGESTS_FILE = new URL("answers/digests.txt", import.meta.url)
const ABOUT_DIGESTS =
  "# Everything that no line says, see `digests.ts`. Written like the answers. The command names each case that has another one."
export async function readDigests(): Promise<Digests> {
  const file = Bun.file(DIGESTS_FILE)
  const all = parseAnswers((await file.exists()) ? await file.text() : "")
  return new Map(Array.from(all, ([name, { lines, linux }]) => [name, lines.concat(linux)]))
}
export const formatDigests = (digests: Digests): string =>
  textOf(ABOUT_DIGESTS, [BEGINNING].concat(Array.from(CASES.keys())), digests)
/** What is not as it was written. */
export function notAsWritten(
  written: readonly string[] | undefined,
  lines: readonly string[],
): string[] {
  if (!written) return ["nobody has written an answer for this case, see `write-answers.ts`"]
  const [gone, more] = [
    written.filter((line) => !lines.includes(line)).map((line) => `written: ${line}`),
    lines.filter((line) => !written.includes(line)).map((line) => `now:     ${line}`),
  ]
  if (gone.length + more.length === 0 && written.join() !== lines.join())
    return ["the lines have another order, or one is there twice"]
  return gone.concat(more)
}
