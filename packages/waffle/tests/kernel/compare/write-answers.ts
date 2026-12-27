/**
 * Writes the answers of the cases anew, for somebody who then reads what has changed:
 *
 *   LAB_CORE_MODULES=/tmp/core bun tests/kernel/compare/write-answers.ts [--side-by-side N] [WORDS...]
 *
 * Only cases with one of the words in their name. An answer is not written when the two cores differ, or when this computer's Linux
 * does something else and the case doesn't say why. When the world with which all cases begin is another one, only a run without
 * words writes that.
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
  BEGINNING,
  DIGESTS_FILE,
  formatAnswers,
  formatDigests,
  readAnswers,
  readDigests,
} from "./answers.ts"
import { CASES, GROUPS } from "./cases.ts"
import { aboutLinux } from "./linux/about.ts"
import { type OnLinux, runOnLinux } from "./linux/check.ts"
import { buildCaller, callerIn } from "./linux/sandbox.ts"
import { inOneWorld, type News, renew, type Tried } from "./renew.ts"

const SHARE = "--share"
const SIDE_BY_SIDE = "--side-by-side"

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
/** Of one case that shows the same as before. */
const MOST_LINES = 12
function shortened({ name, lines }: News): News {
  const more = lines.length - MOST_LINES
  return more <= 0
    ? { name, lines }
    : { name, lines: lines.slice(0, MOST_LINES).concat(`and ${more} lines more`) }
}
function report(news: readonly News[]): void {
  for (const { name, lines } of news) console.log(`${name}:\n  ${lines.join("\n  ")}`)
}
async function writeAll(args: readonly string[]): Promise<void> {
  const isMany = args[0] === SIDE_BY_SIDE
  const [count, words] = isMany ? [Number(args[1]), args.slice(2)] : [1, args]
  const tried = inOneWorld(await inShares(count, words))
  const before = { answers: await readAnswers(), digests: await readDigests() }
  const { files, world, shown, silent, gone } = renew(before, tried, words.length === 0)
  if (world.length > 0) report([{ name: BEGINNING, lines: world }])
  if (!files) {
    console.log("Nothing is written. Every case begins with that, so only a run without words may.")
    process.exitCode = 1
    return
  }
  for (const group of Object.keys(GROUPS))
    await Bun.write(answersFile(group), formatAnswers(group, files.answers))
  await Bun.write(DIGESTS_FILE, formatDigests(files.digests))
  report(shown)
  const wrong = tried.filter(({ bad }) => bad.length > 0)
  console.log(`${shown.length} of ${tried.length - wrong.length} answers are new or have changed.`)
  console.log(`${silent.length} more show the same lines and have other digests:`)
  report(silent.map(shortened))
  if (gone.length > 0) report([{ name: "no case has these names any more", lines: gone }])
  if (wrong.length === 0) return
  console.log(`${wrong.length} are wrong and stay as they were:`)
  report(wrong.map(({ name, bad }) => ({ name, lines: bad })))
  process.exitCode = 1
}

const [first, ...rest] = process.argv.slice(2)
if (first === SHARE) {
  await runShare(rest)
  process.exit(0)
}
await writeAll(process.argv.slice(2))
