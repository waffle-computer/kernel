/**
 * Every function that the kernel's module offers has a stop test, or a reason why it needs none. A function that somebody adds
 * isn't in the lists, and this says so. `LAB_CORE=rust-checked bun packages/waffle/tests/kernel/core/listed.ts`.
 *
 * `LAB_REACHED` names an empty folder in which `second-module.ts` and `hard-tests.ts stopped` have left which places they came
 * to. Then this also names each line that changes the tables and that neither came to, with its function.
 */
import { readdirSync } from "node:fs"
import { isStore, readSites, type Site } from "../../../../../lab/core-rust/store-check.ts"
import { STOPS } from "../../../../../lab/combined/core/stops.ts"
import { STOPPED } from "../../../../../lab/core-rust/stopped.ts"
import { coreFile } from "./files.ts"

/** Which cases stop in the middle of a function. Those that several share are named once for each. */
const STOPPED_IN: Readonly<Record<string, readonly string[]>> = {
  open: ["open a file", "make a file", "empty a file"],
  close: ["close one of two", "close the last"],
  dup: ["dup"],
  mask: ["block a signal"],
  stat: ["stat"],
  stat_into: ["stat"],
  fork: ["fork", "fork in a thread"],
  pipe: ["pipe"],
  read: ["read a part", "read everything", "read of several steps in a thread"],
  write: ["write a little", "write much", "write of several steps in a thread"],
  let_go: ["read of several steps in a thread", "write of several steps in a thread"],
  wait: ["wait for one that has ended"],
  wait_into: ["wait for one that has ended"],
  end: ["exit", "end of a thread"],
}
/** These change nothing that another Worker relies on. */
const CHANGE_NOTHING: Readonly<Record<string, string>> = {
  version: "a number of the build",
  staged: "an address",
  put: "bytes for the stage, which is the Worker's own",
  put_long: "bytes for the stage",
  take: "bytes from the stage",
  take_long: "bytes from the stage",
  file_over: "the row for questions to the disk, which is the process's own",
}

/** Functions of the source with a line that no stop test comes to, and why that is so. */
const NOT_REACHED: Readonly<Record<string, string>> = {}
/** The function that has the line, and not the one of `ground` that stores for it. */
const ownerOf = ({ within }: Site): string =>
  within.find((name) => !/^(word|bytes|undo::(Notes|Marked)|lock::Locked)\b/.test(name)) ?? ""
/** The lines that no test came to, by their functions. The compiler copies lines, and one of the copies is enough. */
async function missedLines(directory: string): Promise<ReadonlyMap<string, readonly string[]>> {
  const sites = await readSites()
  const files = readdirSync(directory)
  const read = files.map(async (file) => (await Bun.file(`${directory}/${file}`).json()) as number[])
  const reached = new Set((await Promise.all(read)).flat())
  const cameTo = new Set(sites.filter((_, index) => reached.has(index)).map(({ line }) => line))
  const missed = sites.filter((site) => isStore(site) && !cameTo.has(site.line))
  const byFunction = Map.groupBy(missed, ownerOf)
  return new Map(
    Array.from(byFunction, ([name, all]) => [name, Array.from(new Set(all.map(({ line }) => line)))]),
  )
}

const wrong: string[] = []
const known = new Set(STOPS.concat(STOPPED))
for (const [name, cases] of Object.entries(STOPPED_IN))
  for (const one of cases)
    if (!known.has(one)) wrong.push(`${name}: there is no stop test "${one}"`)
const module = await WebAssembly.compile(await coreFile("plain/kernel.wasm"))
const offered = WebAssembly.Module.exports(module)
  .filter(({ kind }) => kind === "function")
  .map(({ name }) => name)
for (const name of offered)
  if (!(name in STOPPED_IN) && !(name in CHANGE_NOTHING))
    wrong.push(`${name}: no stop test. Add one to lab/core-rust/stopped.ts, and its name here`)
for (const name of Object.keys({ ...STOPPED_IN, ...CHANGE_NOTHING }))
  if (!offered.includes(name)) wrong.push(`${name}: the module doesn't offer it any more`)
const directory = process.env.LAB_REACHED
if (directory) {
  const missed = await missedLines(directory)
  for (const [name, lines] of missed)
    if (!(name in NOT_REACHED))
      wrong.push(`${name}: no stop test comes to ${lines.toSorted().join(", ")}`)
  for (const name of Object.keys(NOT_REACHED))
    if (!missed.has(name)) wrong.push(`${name}: the stop tests come to all of it by now`)
}
for (const line of wrong) console.log(`WRONG: ${line}`)
if (wrong.length === 0) console.log(`ok: ${offered.length} functions`)
process.exit(wrong.length === 0 ? 0 : 1)
