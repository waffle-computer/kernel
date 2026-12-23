/**
 * What single calls cost before and after a change of the import code, in one engine. Both versions are in one page, twice
 * each, and take turns. An engine compiles the same code in another way each time, so there are many pages, and the two equal
 * ones say how much that is. Usage: LAB_BEFORE=<checkout> bun call-costs.ts ENGINE [PAGES]
 */
import { type Engine, openLab } from "../combined/browsers.ts"
import { load } from "../home/browsers.ts"
import type { Row } from "./call-costs-page.ts"

const [engine = "chromium", pages = "10"] = process.argv.slice(2) as [Engine, string?]
const before = process.env.LAB_BEFORE!
/** What `side.ts` needs, from the other checkout. */
const PARTS = ["abi/gate", "abi/wire", "combined/core/world", "combined/imports", "terminals/install"]
const built = await Bun.build({
  entrypoints: [`${import.meta.dir}/call-costs-page.ts`], target: "browser", format: "iife", minify: true,
  plugins: [{ name: "before", setup(build) {
    build.onResolve({ filter: /^#before$/ }, () => ({ path: `${before}/lab/isolation/call-costs-side.ts` }))
  } }],
})
if (!built.success) throw new AggregateError(built.logs)
for (const part of PARTS) if (!(await Bun.file(`${before}/lab/${part}.ts`).exists())) throw new Error(`no ${part} in ${before}`)
const lab = await openLab(engine)
console.log(`${engine} ${lab.version}, load ${load()}`)
const middle = (values: readonly number[]): number => values.toSorted((a, b) => a - b)[values.length >> 1]!
const percent = (ratio: number): string => `${ratio >= 1 ? "+" : ""}${((ratio - 1) * 100).toFixed(1)} %`
const rows = new Map<string, (readonly number[])[]>()
for (let page = 0; page < Number(pages); page++) {
  if (page > 0) await lab.reload()
  await lab.run((await built.outputs[0]!.text()) as never)
  for (const { name, ns } of await lab.run("callCosts()" as never) as readonly Row[]) rows.set(name, (rows.get(name) ?? []).concat([ns]))
}
for (const [name, all] of rows) {
  const before = all.map(([a, , c]) => (a! + c!) / 2)
  const after = all.map(([, b, , d]) => (b! + d!) / 2)
  const apart = all.map(([a, b, c, d]) => Math.max(a! / c!, c! / a!, b! / d!, d! / b!))
  console.log(`${name}: before ${middle(before).toFixed(0)} ns, after ${middle(after).toFixed(0)} ns, in the middle of all pages ${percent(middle(after.map((ns, i) => ns / before[i]!)))}, two equal ones ${percent(middle(apart))}`)
}
console.log(`load ${load()}`)
await lab.close()
