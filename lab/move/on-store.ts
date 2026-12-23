/**
 * Run main's own unit tests with the new file store in place of today's in-memory driver, in a scratch copy of this
 * checkout. Needs `bun install` and `bun run prepare:package` first.
 * Usage: bun on-store.ts [--plain | --none] OUT.json [TEST FILE]...
 * `--plain` runs the same tests in the same way on today's driver, to compare with (`compare.ts`).
 * `--none` puts in a driver that refuses to start. What still passes never used the driver and says nothing about the store.
 */
import { appendFileSync, cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { availableParallelism } from "node:os"
import { basename, resolve } from "node:path"
import { testsReaching } from "./reaches.ts"

const CHECKOUT = resolve(import.meta.dir, "../..")
const SCRATCH_ROOT = process.env.LAB_SCRATCH ?? "/work/tmp"
const DRIVER = "vfs/tmpfs.ts"
export interface Case {
  readonly file: string
  readonly name: string
  readonly result: "pass" | "fail" | "skip"
  readonly why: string
}
const plainText = (xml: string): string => xml.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&apos;", "'").replaceAll("&#10;", "\n").replaceAll("&amp;", "&")
function casesOf(xml: string): Case[] {
  return Array.from(xml.matchAll(/<testcase ([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g), ([, attributes, , body = ""]) => {
    const of = (name: string): string => plainText(new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(attributes!)?.[1] ?? "")
    const result = body.includes("<failure") ? "fail" : body.includes("<skipped") ? "skip" : "pass"
    return { file: of("file"), name: `${of("classname")} > ${of("name")}`, result, why: result === "fail" ? plainText(body).trim().slice(0, 600) : "" }
  })
}

enum Side {
  Store = "the new file store",
  Plain = "today's driver",
  None = "a driver that refuses to start",
}
const FLAGS: Readonly<Record<string, Side>> = { "--plain": Side.Plain, "--none": Side.None }
const STORE_DRIVER = `export { TmpfsBudget, TmpfsDriver } from "../../../lab/move/store-driver.ts"\nexport type { TmpfsActiveMapping } from "./shared/tmpfs-shared.js"\n`
const NO_DRIVER = `import { TmpfsDriver as Driver } from "../../../lab/move/store-driver.ts"
export { TmpfsBudget } from "../../../lab/move/store-driver.ts"
export type { TmpfsActiveMapping } from "./shared/tmpfs-shared.js"
export class TmpfsDriver extends Driver {
  constructor(...args: ConstructorParameters<typeof Driver>) {
    super(...args)
    throw new Error("This run has no driver")
  }
}
`

const args = process.argv.slice(2)
const side = FLAGS[args[0]!] ?? Side.Store
if (side !== Side.Store) args.shift()
const out = resolve(args.shift() ?? "on-store.json")
const scratch = mkdtempSync(`${SCRATCH_ROOT}/redesign-move-`)
const stop = (): void => rmSync(scratch, { recursive: true, force: true })
process.on("exit", stop)
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => process.exit(1))
cpSync(CHECKOUT, `${scratch}/copy`, { recursive: true, verbatimSymlinks: true, filter: (from) => basename(from) !== ".git" && !from.includes("/target/") })
const waffle = `${scratch}/copy/packages/waffle`
const files = args.length > 0 ? args : testsReaching(waffle, DRIVER)
if (side !== Side.Plain) writeFileSync(`${waffle}/${DRIVER}`, side === Side.Store ? STORE_DRIVER : NO_DRIVER)
/** A test that waits for a driver that never starts would hold up everything. So few files run together, and not for long. */
const GROUP = Number(process.env.LAB_GROUP ?? 40)
const GROUP_MS = Number(process.env.LAB_GROUP_SECONDS ?? 300) * 1000
const KILL_AFTER_MS = 10_000
const parallel = Math.max(2, Math.min(12, availableParallelism() >> 1))
const cases: Case[] = []
/** Files whose run was ended. Their cases may be missing, and missing is not passed. */
const cut: string[] = []
writeFileSync(`${out}.log`, "")
async function runGroup(group: readonly string[], number: number): Promise<void> {
  const report = `${scratch}/junit-${number}.xml`
  const run = Bun.spawn([process.execPath, "test", `--parallel=${parallel}`, "--timeout=30000", "--reporter=junit", `--reporter-outfile=${report}`, ...group], {
    cwd: waffle, env: { ...process.env, BUN_JSC_numberOfGCMarkers: "1", NO_COLOR: "1" }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  })
  const said = Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text()])
  let isLate = false
  const limit = setTimeout(() => { isLate = true; run.kill("SIGINT") }, GROUP_MS)
  const end = setTimeout(() => run.kill("SIGKILL"), GROUP_MS + KILL_AFTER_MS)
  await run.exited
  clearTimeout(limit)
  clearTimeout(end)
  appendFileSync(`${out}.log`, (await Promise.race([said, Bun.sleep(KILL_AFTER_MS).then(() => ["", "The output was held open by a child\n"])])).join(""))
  if (isLate) cut.push(...group)
  if (existsSync(report)) cases.push(...casesOf(readFileSync(report, "utf8")))
}
for (let from = 0; from < files.length; from += GROUP) await runGroup(files.slice(from, from + GROUP), from)
await Bun.write(out, JSON.stringify(cases, null, 1))
const count = (result: Case["result"]): number => cases.filter((one) => one.result === result).length
console.log(`${files.length} files on ${side}: ${count("pass")} pass, ${count("fail")} fail, ${count("skip")} skipped`)
if (cut.length > 0) console.log(`Ended after ${GROUP_MS / 1000} s, so cases may be missing: ${cut.join(" ")}`)
process.exit(0)
