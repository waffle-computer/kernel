/**
 * The large tree in one engine, with the files on its real storage. LAB_VOLUME is the folder that `make.ts` filled.
 * Usage: bun browser.ts ENGINE [ROWS] [PAGES] [WORD...]. Without a word it does all steps. `alone` leaves the second program out.
 */
import { type Engine, openLab } from "../../combined/browsers.ts"
import type { Result } from "../../combined/driver.ts"
import { runStep, type Shell, someContents, STEPS } from "./cases.ts"
import { grown } from "./figures.ts"
import { planOf } from "./plan.ts"

const [engine = "chromium", rows = "8192", pages = "2048", ...words] = process.argv.slice(2) as [Engine, string?, string?, ...string[]]
const ALONE = "alone"
const VOLUME = "large"
const CHECKED_FILES = 100
const from = process.env.LAB_VOLUME ?? "/work/cache/waffle-redesign/late/tree/large"
const { files } = (await Bun.file(`${from}/facts.json`).json()) as { files: number }
const isAlone = words.includes(ALONE)
const wanted = words.filter((word) => word !== ALONE)
const plan = await planOf(files)
const lab = await openLab(engine, { entries: import.meta.dir, guests: ["late"], files: { volume: `${from}/volume` } })
const shell: Shell = { sh: (script) => lab.call<Result>("sh", script) }
const figures = (): Promise<Record<string, number>> => lab.call("figures")
let bad = 0
function say(wrong: readonly string[], ...what: readonly unknown[]): void {
  bad += wrong.length
  console.log(wrong.length > 0 ? "BAD" : "ok", engine, `${rows} rows, ${pages} pages`, ...what, wrong.join("\n  "))
}
const options = { volume: VOLUME, rows: Number(rows), pages: Number(pages) }
async function contents(): Promise<void> {
  const wrong: string[] = []
  for (const [path, expected] of someContents(plan, CHECKED_FILES)) if ((await shell.sh(`cat '${path}'`)).out !== expected) wrong.push(`contents of ${path}`)
  say(wrong, "contents of", CHECKED_FILES, "files")
}
try {
  const started = performance.now()
  const bytes = await lab.call<number>("copy", "/volume", VOLUME)
  const copied = performance.now()
  await lab.call("boot", options)
  console.log(engine, lab.version, `${bytes} bytes copied in ${(copied - started).toFixed(0)} ms, open in ${(performance.now() - copied).toFixed(0)} ms`)
  for (const step of STEPS.filter(({ name }) => wanted.length === 0 || wanted.includes(name))) {
    const before = await figures()
    const { name, ms, wrong, second } = await runStep(shell, plan, step, !isAlone)
    say(wrong, `${name}:`, `${ms.toFixed(0)} ms`, second ? JSON.stringify(second) : "", JSON.stringify(grown(before, await figures())))
  }
  if (wanted.length === 0) await contents()
  say(await lab.call<string[]>("audit"), "tables")
  await lab.reload()
  await lab.call("boot", options)
  if (wanted.length === 0) await contents()
  say(await lab.call<string[]>("audit"), "tables after a reload")
} catch (error) {
  say([String(error).slice(0, 2000)], "stopped", await Promise.race([lab.call("describe").catch(String), Bun.sleep(2000)]))
} finally {
  await Promise.race([lab.close(), Bun.sleep(5000)])
}
process.exit(bad === 0 ? 0 : 1)
