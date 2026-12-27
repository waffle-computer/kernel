/**
 * The written answers of the cases, a file for each group in `answers/`. The name of a case is a line of its own, and what it shows
 * is below that, two letters further in. What is known about Linux comes last. No test writes here. `write-answers.ts` does, and
 * whoever calls that reads the diff. What the preparations leave is in `prepared.txt`, a digest for each way in which a case runs.
 */
import { GROUPS } from "./cases.ts"
import { isAboutLinux } from "./linux/about.ts"

export interface Written {
  readonly lines: readonly string[]
  /** As `linux/about.ts` says it. Without a line Linux has done the same. */
  readonly linux: readonly string[]
}
export type Answers = ReadonlyMap<string, Written>
/** By the name of the case. */
export type Prepared = ReadonlyMap<string, string>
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
  const blocks = Object.keys(GROUPS[group]!)
    .filter((name) => answers.has(name))
    .map((name) => {
      const { lines, linux } = answers.get(name)!
      return [name].concat(lines.concat(linux).map((line) => INDENT + line)).join("\n")
    })
  return `${[HEAD].concat(blocks).join("\n\n")}\n`
}
export async function readAnswers(): Promise<Answers> {
  const files = Object.keys(GROUPS).map((group) => Bun.file(answersFile(group)))
  const texts = await Promise.all(
    files.map(async (file) => ((await file.exists()) ? file.text() : "")),
  )
  return withNames(texts.flatMap((text) => Array.from(parseAnswers(text))))
}
export const PREPARED_FILE = new URL("answers/prepared.txt", import.meta.url)
const ABOUT_PREPARED =
  "# What there is before each call: a digest for a run as it is, with threads and with a disk. Written like the answers."
export async function readPrepared(): Promise<Prepared> {
  const file = Bun.file(PREPARED_FILE)
  const lines = (await file.exists()) ? (await file.text()).split("\n") : []
  const parts = lines.map((line) => /^(.+): (#[#\w ]+)$/.exec(line))
  return withNames(parts.filter((part) => part !== null).map(([, name, all]) => [name!, all!]))
}
/** In the order of the cases. */
export function formatPrepared(prepared: Prepared): string {
  const names = Object.values(GROUPS).flatMap((cases) => Object.keys(cases))
  const lines = names
    .filter((name) => prepared.has(name))
    .map((name) => `${name}: ${prepared.get(name)}`)
  return `${[ABOUT_PREPARED].concat(lines).join("\n")}\n`
}
/** When another state was there before the call than when the answer was written. */
export const notAsPrepared = (written: string | undefined, now: string): string[] =>
  written === now ? [] : [`before the call it isn't as it was: ${now}, and written is ${written}`]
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
    return ["the lines have another order"]
  return gone.concat(more)
}
