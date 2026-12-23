/**
 * The cases of `threaded.ts` in browsers, whose engines run the second thread and the calls in other ways than Bun.
 * Usage: bun threaded-browsers.ts ENGINE... Exit status: how many cases did harm.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { type Engine, openLab } from "../combined/browsers.ts"
import { SCRATCH } from "../combined/places.ts"
import { boot, meet, sh } from "./browser-beside.ts"
import { Second } from "./second-thread.ts"
import { LOOK, PREPARE, saysNames, THREADED } from "./threaded-cases.ts"

const ROUNDS = 4
const SEED = 1
const WRITER = "second-thread-worker"
const CASES = Object.values(Second).flatMap((kind) => THREADED.map((each) => ({ ...each, kind })))

await mkdir(SCRATCH, { recursive: true })
const scratch = await mkdtemp(`${SCRATCH}/threaded-`)
const built = await Bun.build({ entrypoints: [`${import.meta.dir}/${WRITER}.ts`], outdir: scratch, target: "browser", format: "esm" })
if (!built.success) throw new AggregateError(built.logs)
let bad = 0
for (const engine of process.argv.slice(2) as Engine[]) {
  const lab = await openLab(engine, { entries: `${import.meta.dir}/threaded-lab`, files: { [`${WRITER}.js`]: `${scratch}/${WRITER}.js` } })
  const expected = await boot(lab)
  let harmless = 0
  for (const { name, kind, program } of CASES) {
    await lab.call("secondThread", kind, SEED)
    const wrong: string[] = []
    for (let round = 0; round < ROUNDS && wrong.length === 0; round++) {
      await sh(lab, PREPARE)
      await lab.call("keepSecret")
      wrong.push(...(await meet(lab, { name, programs: [program] }, expected)), ...(await lab.call<string[]>("leaked")))
      const looked = await sh(lab, LOOK)
      if (!looked || !saysNames(looked.out)) wrong.push(`the files say ${JSON.stringify(looked?.out)}`)
    }
    if (!(await lab.call<boolean>("hasTried"))) wrong.push("nothing changed a memory, so nothing was tried")
    if (wrong.length === 0) harmless++
    else console.log(`${engine} | ${name}, ${kind} | ${wrong.join("; ").slice(0, 400)}`)
  }
  console.log(`${engine} ${lab.version} | ${harmless} of ${CASES.length} programs with a second thread are harmless`)
  bad += CASES.length - harmless
  await lab.crash()
  await lab.close()
}
await rm(scratch, { recursive: true })
process.exit(bad)
