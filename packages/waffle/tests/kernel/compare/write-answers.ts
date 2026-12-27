/**
 * Writes the answers of the cases anew, for somebody who then reads what has changed:
 *
 *   LAB_CORE_MODULES=/tmp/core bun tests/kernel/compare/write-answers.ts [--side-by-side N] [WORDS...]
 *
 * Only cases with one of the words in their name. An answer is not written when the two cores differ, or when this computer's Linux
 * does something else and the case doesn't say why.
 */
// First, because it takes the place of the clock that the store keeps.
import "../hosts/clocks.ts"
import { coreFile } from "../core/files.ts"
import { compareBoth } from "../hosts/compare.ts"
import { tellInRust } from "../hosts/written.ts"
import { makeRunFolder } from "../runner/folder.ts"
import { MANY_MEMORIES } from "../runner/suite.ts"
import {
  answersFile,
  type Answers,
  BEGINNING,
  DIGESTS_FILE,
  formatAnswers,
  formatDigests,
  notAsWritten,
  readAnswers,
  readDigests,
  type Written,
} from "./answers.ts"
import { CASES, GROUPS } from "./cases.ts"
import { linesOfBeginnings, linesOfWays, notAsDigested } from "./digests.ts"
import { aboutLinux } from "./linux/about.ts"
import { type OnLinux, runOnLinux } from "./linux/check.ts"
import { buildCaller, callerIn } from "./linux/sandbox.ts"
import type { Told } from "./written.ts"

const SHARE = "--share"
const SIDE_BY_SIDE = "--side-by-side"

interface Tried extends Written {
  readonly name: string
  readonly ways: Told["ways"]
  readonly beginnings: Told["beginnings"]
  readonly bad: readonly string[]
}

const matching = (words: readonly string[]): string[] =>
  Array.from(CASES.keys()).filter(
    (name) => words.length === 0 || words.some((word) => name.includes(word)),
  )
async function tryCase(name: string, there: OnLinux): Promise<Tried> {
  const wrong = (bad: readonly string[]): Tried => ({
    name,
    lines: [],
    ways: [],
    beginnings: [],
    linux: [],
    bad,
  })
  const { bad: unequal } = await compareBoth(name, coreFile)
  if (unequal.length > 0) return wrong(unequal)
  const { lines, ways, beginnings, bad: broken } = await tellInRust(name, coreFile)
  if (broken.length > 0) return wrong(broken)
  const { lines: linux, bad } = aboutLinux(CASES.get(name)!, lines, there)
  return { name, lines, ways, beginnings, linux, bad }
}
/** Prints a line for each case of a share. */
async function runShare([which, of, folder, ...words]: readonly string[]): Promise<void> {
  const names = matching(words).filter((_, i) => i % Number(of) === Number(which))
  const onLinux = new Map<string, OnLinux>()
  // Linux comes first, because the cores stop the clock of this process.
  for (const name of names)
    onLinux.set(name, await runOnLinux(CASES.get(name)!, callerIn(folder!), folder!))
  for (const name of names) console.log(JSON.stringify(await tryCase(name, onLinux.get(name)!)))
}
type Child = Bun.Subprocess<"ignore", "pipe", "inherit">
const begin = (args: readonly string[]): Child =>
  Bun.spawn([process.execPath, import.meta.path, SHARE, ...args], {
    env: { ...process.env, ...MANY_MEMORIES },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
  })
async function resultsOf(child: Child): Promise<Tried[]> {
  const text = await new Response(child.stdout).text()
  if ((await child.exited) !== 0) throw new Error(`a share ended with ${child.exitCode}`)
  const lines = text.split("\n").filter((line) => line !== "")
  return lines.map((line) => JSON.parse(line) as Tried)
}
/** The processes that this starts end in here. */
async function inShares(count: number, words: readonly string[]): Promise<Tried[]> {
  const folder = await makeRunFolder()
  const children: Child[] = []
  try {
    await buildCaller(folder.path)
    for (let i = 0; i < count; i++)
      children.push(begin([String(i), String(count), folder.path].concat(words)))
    return (await Promise.all(children.map(resultsOf))).flat()
  } finally {
    for (const child of children) child.kill()
    await Promise.all(children.map((child) => child.exited))
    await folder.remove()
  }
}
const report = (name: string, lines: readonly string[]): void =>
  console.log(`${name}:\n  ${lines.join("\n  ")}`)
/** The names of the cases that show the same as before and do something else are for whoever reads the diff. */
async function writeDigests(right: readonly Tried[], told: ReadonlySet<string>): Promise<void> {
  const before = await readDigests()
  const others = right.flatMap(({ name, ways }) => {
    const unlike = notAsDigested(before.get(name), ways)
    return unlike.length === 0 ? [] : [{ name, unlike }]
  })
  const now = new Map(Array.from(before).filter(([name]) => CASES.has(name) || name === BEGINNING))
  const [first] = right
  if (first) now.set(BEGINNING, linesOfBeginnings(first.beginnings))
  for (const { name, ways } of right) now.set(name, linesOfWays(ways))
  await Bun.write(DIGESTS_FILE, formatDigests(now))
  const silent = others.filter(({ name }) => !told.has(name))
  console.log(`${others.length} have other digests, and ${silent.length} of them the same lines:`)
  for (const { name, unlike } of silent) report(name, unlike.slice(0, MOST_LINES))
}
/** Of one case. */
const MOST_LINES = 12
async function writeAll(args: readonly string[]): Promise<void> {
  const isMany = args[0] === SIDE_BY_SIDE
  const [count, words] = isMany ? [Number(args[1]), args.slice(2)] : [1, args]
  const tried = await inShares(count, words)
  const before = await readAnswers()
  const right = tried.filter(({ bad }) => bad.length === 0)
  const changed = right.flatMap(({ name, lines, linux }) => {
    const was = before.get(name)
    const all = lines.concat(linux)
    const others = was ? notAsWritten(was.lines.concat(was.linux), all) : all
    return others.length === 0 ? [] : [{ name, others }]
  })
  for (const { name, others } of changed) report(name, others)
  const answers: Answers = new Map(
    Array.from(before)
      .filter(([name]) => CASES.has(name))
      .concat(right.map(({ name, lines, linux }) => [name, { lines, linux }])),
  )
  for (const group of Object.keys(GROUPS))
    await Bun.write(answersFile(group), formatAnswers(group, answers))
  console.log(`${changed.length} of ${right.length} answers are new or have changed.`)
  await writeDigests(right, new Set(changed.map(({ name }) => name)))
  const wrong = tried.filter(({ bad }) => bad.length > 0)
  if (wrong.length === 0) return
  console.log(`${wrong.length} are wrong and stay as they were:`)
  for (const { name, bad } of wrong) report(name, bad)
  process.exitCode = 1
}

const [first, ...rest] = process.argv.slice(2)
if (first === SHARE) {
  await runShare(rest)
  process.exit(0)
}
await writeAll(process.argv.slice(2))
