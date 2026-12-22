/**
 * Reloads one tab many times, with a kernel and programs on every page, and looks whether
 * the browser still has room for them and gives the old pages' memory back.
 * Whoever keeps an old page alive also keeps its programs' code, and Firefox has room for a fixed amount of that.
 * Usage: bun reloads.ts ENGINE COUNT [collect]. With `collect` garbage is collected before each look at the memory, so what is left
 * is kept by something. Without it, the browser decides, and Firefox waits for long.
 */
import { type Engine, openLab } from "./browsers.ts"
import type { Result } from "./driver.ts"

const [engine, count, how] = process.argv.slice(2) as [Engine, string, string?]
const SCRIPT = "seq 3 | sort | head -n 1 | wc -l; bash -c 'x=$(echo a); echo $x'"
const EXPECTED = "1\na\n"
const EVERY = 10

const lab = await openLab(engine)
const memory = [Math.round(await lab.memory())]
/** MiB of each old page, once the browser has warmed up. A page that is kept costs about 80. */
const MOST_KEPT = 20
let firstBad = 0
for (let i = 1; i <= Number(count) && firstBad === 0; i++) {
  await lab.call("boot")
  const { out } = await lab.call<Result>("sh", SCRIPT)
  if (out !== EXPECTED) firstBad = i
  await lab.reload()
  if (i % EVERY !== 0) continue
  if (how === "collect") await lab.collect()
  memory.push(Math.round(await lab.memory()))
}
// The first pages also fill the browser's own caches.
const kept = (memory.at(-1)! - memory[1]!) / (Number(count) - EVERY)
const isRight = firstBad === 0 && kept < MOST_KEPT
console.log(engine, lab.version, how ?? "", isRight ? "right" : "WRONG", firstBad === 0 ? `programs ran on ${count} pages` : `a program failed on page ${firstBad}`, `${kept.toFixed(0)} MiB more for each after the first ${EVERY}. MiB after every ${EVERY} pages: ${memory.join(" ")}`)
await lab.close()
process.exit(isRight ? 0 : 1)
