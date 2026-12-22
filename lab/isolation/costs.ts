/**
 * What this part adds to the time of programs, in one engine. Usage: LAB_BEFORE=<checkout before it> bun costs.ts ENGINE [NAME...],
 * where a name is `bulk` or a program.
 */
import { type Engine, openLab } from "../combined/browsers.ts"
import { load } from "../home/browsers.ts"

const [engine = "chromium", ...names] = process.argv.slice(2) as [Engine, ...string[]]
const before = process.env.LAB_BEFORE!
const built = await Bun.build({
  entrypoints: [`${import.meta.dir}/costs-page.ts`], target: "browser", format: "iife",
  plugins: [{ name: "before", setup: (build) => void build.onResolve({ filter: /^#before$/ }, () => ({ path: `${before}/lab/combined/prepare.ts` })) }],
})
if (!built.success) throw new AggregateError(built.logs)
const lab = await openLab(engine)
console.log(`${engine} ${lab.version}, load ${load()}`)
await lab.run((await built.outputs[0]!.text()) as never)
for (const name of names) console.log(await lab.run((name === "bulk" ? 'costs.bulk().join("\\n")' : `costs.looks("${name}")`) as never))
console.log(`load ${load()}`)
await lab.close()
