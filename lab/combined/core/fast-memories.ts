/**
 * Does the kernel's memory take one of the few memories that WebKit gives 4 GiB of address space each, so that programs
 * need no bounds checks? Usage: bun fast-memories.ts [NAME=DIRECTORY...], where `freeze.ts` has built each directory. It
 * creates memories in an empty page and in each build after its start, and looks at the address space of the page's
 * process. WebKit takes them from a range it has reserved before, so the process does not grow. But it forbids access to
 * what follows the memory's own pages, and such a forbidden piece of 4 GiB can be counted.
 */
import { readdir, readFile } from "node:fs/promises"
import { ENGINES, PLAYWRIGHT } from "../../home/browsers.ts"
import { openLab } from "../browsers.ts"
import { kernelLayout, newMemory } from "../kernel/memory.ts"

const GIB = 2 ** 30
/** The forbidden piece behind a fast memory: 4 GiB, some more at its end, and without the pages in use. */
const FORBIDDEN = { least: 3.9 * GIB, most: 4.2 * GIB }
const PROGRAMS = 12
const headers = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp", "content-type": "text/html" }
const WASM_PAGE = 65536
const bytes = Math.ceil(newMemory(kernelLayout()).byteLength / WASM_PAGE) * WASM_PAGE

async function processes(): Promise<number[]> {
  const found: number[] = []
  for (const pid of (await readdir("/proc")).map(Number).filter(Number.isInteger)) {
    const line = await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "")
    if (/W(PE|ebKit)WebProcess/.test(line)) found.push(pid)
  }
  return found
}
/** How many forbidden pieces of about 4 GiB a process has. */
async function fastMemories(pid: number): Promise<number> {
  const pieces = (await readFile(`/proc/${pid}/maps`, "utf8")).matchAll(/^([0-9a-f]+)-([0-9a-f]+) ---/gm)
  return Array.from(pieces, ([, from, to]) => parseInt(to!, 16) - parseInt(from!, 16)).filter((size) => size >= FORBIDDEN.least && size <= FORBIDDEN.most).length
}

const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("<!doctype html><script>kept = []</script>", { headers }) })
const { webkit } = (await import(PLAYWRIGHT)) as typeof import("playwright")
const { FAST_MEMORIES } = process.env
if (FAST_MEMORIES) process.env.JSC_useWasmFastMemory = FAST_MEMORIES
const own = async (others: ReadonlySet<number>): Promise<readonly number[]> => (await processes()).filter((pid) => !others.has(pid))
const count = async (pids: readonly number[]): Promise<number> => (await Promise.all(pids.map(fastMemories))).reduce((sum, found) => sum + found, 0)
/** How many fast memories each step adds. */
async function added(pids: readonly number[], step: () => Promise<unknown>): Promise<number> {
  const before = await count(pids)
  await step()
  return await count(pids) - before
}
async function programs(pids: readonly number[], run: (script: string) => Promise<unknown>): Promise<string> {
  const each: number[] = []
  for (let i = 0; i < PROGRAMS; i++) each.push(await added(pids, () => run("(globalThis.kept ??= []).push(new WebAssembly.Memory({ initial: 17, maximum: 1024 })), 0")))
  return `of ${PROGRAMS} programs after it ${each.filter((taken) => taken > 0).length} are fast (${each.join(" ")})`
}
const pages = bytes / WASM_PAGE
const KERNELS = {
  none: "0",
  "Wasm memory": `(globalThis.kept ??= []).push(new WebAssembly.Memory({ initial: ${pages}, maximum: ${pages}, shared: true })), 0`,
  SharedArrayBuffer: `(globalThis.kept ??= []).push(new SharedArrayBuffer(${bytes})), 0`,
}
for (const [kernel, make] of Object.entries(KERNELS)) {
  const others = new Set(await processes())
  const browser = await webkit.launch({ executablePath: ENGINES.webkit })
  const page = await (await browser.newContext()).newPage()
  await page.goto(server.url.href)
  const pids = await own(others)
  const forKernel = await added(pids, () => page.evaluate(make))
  console.log(`${browser.version()}, kernel in ${kernel}: takes ${forKernel}; ${await programs(pids, (script) => page.evaluate(script))}`)
  await browser.close()
}
server.stop(true)
for (const argument of process.argv.slice(2)) {
  const [name, directory] = argument.split("=") as [string, string]
  const others = new Set(await processes())
  const lab = await openLab("webkit", { dist: `${directory}/dist`, programs: `${directory}/programs` })
  const pids = await own(others)
  const forKernel = await added(pids, () => lab.call("boot", { host: { spread: "none" } }))
  console.log(`${lab.version}, ${name}: takes ${forKernel} when it starts; ${await programs(pids, (script) => lab.run(script as never))}`)
  await lab.close()
}
process.exit()
