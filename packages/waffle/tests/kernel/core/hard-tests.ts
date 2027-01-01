/**
 * One of the long parts of the suite `contract` in a process, with other sizes than there. `LAB_CORE_MODULES` names the modules.
 * `LAB_CORE=rust-checked bun tests/kernel/core/hard-tests.ts noted | stopped [SHARE OF [NAME]] | cut-off [SHARE OF [NAME]] | together [FIRST_SEED COUNT STEPS]`,
 * `shared`, `files`, `disk`, `terminals` and `threads` with the same as `together`, and with `rust-loads` `between`, `elsewhere [SHARE OF]` and `walks [SPREADS [NAME]]`. All others also look at each store of `rust-checked`, see `store-check.ts`.
 */
// The kernel keeps the first clock that it sees.
import "../hosts/clocks.ts"
import { positiveCount } from "./counts.ts"
import { stopClock } from "../world.ts"
import { BESIDE_DISK, done } from "./beside-disk.ts"
import { between } from "./between.ts"
import { coreNamed } from "./builds.ts"
import { elsewhere } from "./elsewhere.ts"
import { coreFile } from "./files.ts"
import { noted } from "./noted.ts"
import { cutOff, stopped } from "./stopped.ts"
import { checkStores, saveReached, strayStores } from "./store-check.ts"
import { SHARED } from "./together-shared.ts"
import { FILES } from "./together-files.ts"
import { TERMINALS } from "./together-terminals.ts"
import { manyThreads } from "./together-threads.ts"
import { together } from "./together.ts"
import { chooseCore } from "./version.ts"
import { walks } from "./walks.ts"
import { replayHistories } from "./write-together.ts"

const [kind = "", ...rest] = process.argv.slice(2)
const [a, b, c] = rest.map(Number)
const builds = { core: coreNamed(process.env.LAB_CORE), bytesOf: coreFile }
stopClock()
if (kind === "histories") {
  await replayHistories(rest)
  process.exit(0)
}
const RANDOM = ["together", "shared", "files", "disk", "terminals", "threads"]
const first = a ?? 1
const count = b ?? (kind === "disk" ? 32 : 10)
const steps = c ?? (kind === "disk" ? 1000 : 3000)
if (RANDOM.includes(kind)) {
  positiveCount(count, "seed count")
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(first + (count - 1)))
    throw new Error("invalid seed range")
  positiveCount(steps, "step count")
}
if (kind === "walks" && a !== undefined) positiveCount(a, "spread count")
if (["elsewhere", "stopped", "cut-off"].includes(kind)) {
  const share = a ?? 0
  const of = positiveCount(b ?? 1, "share count")
  if (!Number.isSafeInteger(share) || share < 0 || share >= of) throw new Error("invalid share")
}
if (!RANDOM.includes(kind)) await chooseCore(builds.core, coreFile)
const onLoads = ["between", "elsewhere", "walks"]
if (!onLoads.includes(kind)) await checkStores(process.env.LAB_CORE)
const run = {
  between,
  elsewhere: () => elsewhere(a, b),
  walks: () => walks(a, rest[1]),
  noted,
  stopped: () => stopped(a ?? 0, b ?? 1, rest[2]),
  "cut-off": () => cutOff(a ?? 0, b ?? 1, rest[2]),
  together: () => together(first, count, steps, builds, true),
  shared: () => together(first, count, steps, builds, true, SHARED),
  files: () => together(first, count, steps, builds, true, FILES),
  disk: async () => {
    const { text, bad } = await together(first, count, steps, builds, true, BESIDE_DISK)
    const never = Object.entries(done).filter(([, times]) => times === 0)
    const missing = never.map(([what]) => `it never came to that: ${what}`)
    return { text: `beside a disk (${JSON.stringify(done)}) ${text}`, bad: bad.concat(missing) }
  },
  terminals: () => together(first, count, steps, builds, true, TERMINALS),
  threads: () => manyThreads(first, count, steps, builds, true),
}[kind]
const KINDS =
  "between, elsewhere, walks, noted, stopped, cut-off, together, shared, files, disk, terminals, threads or histories"
if (!run) throw new Error(`${KINDS}?`)
const { text, bad: found } = await run()
if (!text && found.length === 0) throw new Error(`no cases selected for ${kind}`)
await saveReached()
const bad = found.concat(Array.from(strayStores))
console.log(bad.length === 0 ? `ok: ${text}` : `WRONG\n${bad.slice(0, 60).join("\n")}\n${text}`)
process.exit(bad.length === 0 ? 0 : 1)
