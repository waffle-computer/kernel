/**
 * The hostile programs in a browser, beside a pipeline that must not notice them. `hostile.ts` looks deeper, but only under Bun.
 * Usage: bun strangers.ts ENGINE... Exit status: how many programs did harm.
 */
import { type Engine, openLab } from "../combined/browsers.ts"
import { boot, meet, type Stranger } from "./browser-beside.ts"
import { HOSTILE } from "./hostile-cases.ts"
import { large } from "./hog-programs.ts"

/** Large enough that another Worker prepares it. */
const LARGE = 1 << 20

const STRANGERS: readonly Stranger[] = [
  { name: "a large program, three times", programs: [large(LARGE)], script: "for i in 1 2 3; do /work/h0; echo $?; done", out: "0\n0\n0\n" },
  { name: "a large program that is not valid", programs: [large(LARGE).fill(0xff, LARGE >> 1)], script: "/work/h0 2>/dev/null; echo $?", out: "2\n" },
]

let bad = 0
for (const engine of process.argv.slice(2) as Engine[]) {
  const lab = await openLab(engine)
  const expected = await boot(lab)
  const all = STRANGERS.concat(HOSTILE)
  let harmless = 0
  for (const stranger of all) {
    const wrong = await meet(lab, stranger, expected)
    if (wrong.length === 0) harmless++
    else console.log(`${engine} | ${stranger.name} | ${wrong.join("; ").slice(0, 400)}`)
  }
  console.log(`${engine} ${lab.version} | ${harmless} of ${all.length} programs are harmless`)
  bad += all.length - harmless
  await lab.crash()
  await lab.close()
}
process.exit(bad)
