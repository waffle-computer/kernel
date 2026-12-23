/**
 * The same tree on today's kernel, for comparison. Main's page writes it, without the links, the page is loaded again, and
 * the first steps run, with nothing else at work. LAB_DIST is a build of `lab/programs/site.ts`.
 * Usage: bun main.ts ENGINE [FILES] [WORD in a step's name...]
 */
import type { Engine } from "../../combined/browsers.ts"
import { openSite, System } from "../../programs/site.ts"
import { type Ran, Storage } from "../../programs/machine.ts"
import { STEPS } from "./cases.ts"
import { planOf } from "./plan.ts"

const [engine = "chromium", files = "100000", ...words] = process.argv.slice(2) as [Engine, string?, ...string[]]
const TOP = "/big"
/** The first directories of the plan, which are there also when the files don't reach them. */
const TOPS = 2
const AT_ONCE = 64
const PER_CALL = 1000
const LIMIT_MS = 400_000
const NAMES = words.length > 0 ? words : ["find", "ls -lRA", "cp -r"]

type Op = (op: string, ...args: unknown[]) => Promise<unknown>
/** In the page: write these files, some at a time. */
async function write([top, atOnce, rows]: [string, number, (readonly [path: string, size: number])[]]): Promise<void> {
  const machine = (globalThis as unknown as { machine: Op }).machine
  const all = rows[Symbol.iterator]()
  const some = async (): Promise<void> => {
    for (const [path, size] of all) await machine("put", `${top}/${path}`, `# ${path}\n`.padEnd(size, "x").slice(0, size))
  }
  await Promise.all(Array.from({ length: atOnce }, some))
}

const plan = { ...(await planOf(Number(files))), links: [] }
const site = await openSite(engine, System.MAIN)
let bad = 0
try {
  await site.call("boot", { storage: Storage.OPFS })
  const started = performance.now()
  for (let i = 0; i < plan.files.length; i += PER_CALL) {
    await site.page.evaluate(write, [TOP, AT_ONCE, plan.files.slice(i, i + PER_CALL)] as [string, number, (readonly [string, number])[]])
    if (i % 10_000 === 0) console.log(`${i} files after ${(performance.now() - started).toFixed(0)} ms`)
  }
  console.log(`main ${engine} ${site.version}: ${plan.files.length} files written in ${(performance.now() - started).toFixed(0)} ms`)
  await site.call("run", `cd ${TOP}; mkdir -p ${plan.directories.slice(0, TOPS).join(" ")}; sync`, "dash", LIMIT_MS)
  const loading = performance.now()
  await site.reload()
  await site.call("boot", { storage: Storage.OPFS })
  console.log(`main ${engine}: open after a reload in ${(performance.now() - loading).toFixed(0)} ms`)
  const withFiles = new Set(plan.files.flatMap(([path]) => path.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("/"))))
  const written = { ...plan, directories: plan.directories.filter((path, i) => i < TOPS || withFiles.has(path)) }
  for (const { name, script, judge } of STEPS.filter(({ name }) => NAMES.includes(name))) {
    const result = await site.call<Ran>("run", script, "dash", LIMIT_MS)
    const wrong = judge(result, written)
    bad += wrong.length
    console.log(wrong.length > 0 ? "BAD" : "ok", "main", engine, `${name}:`, `${result.ms.toFixed(0)} ms`, wrong.join("\n  ").slice(0, 600))
  }
} finally {
  await Promise.race([site.close(), Bun.sleep(5000)])
}
process.exit(bad === 0 ? 0 : 1)
