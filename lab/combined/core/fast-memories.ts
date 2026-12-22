/**
 * Does the kernel's memory take one of the few memories that WebKit gives 4 GiB of address space each, so that programs
 * need no bounds checks? Usage: bun fast-memories.ts. It creates memories in a page and looks at the address space of
 * its process. WebKit takes them from a range it has reserved before, so the process does not grow. But it forbids
 * access to what follows the memory's own pages, and such a forbidden piece of 4 GiB can be counted.
 */
import { readdir, readFile } from "node:fs/promises"
import { ENGINES, PLAYWRIGHT } from "../../home/browsers.ts"
import { newMemory, plainMemory, storeLayout } from "../kernel/memory.ts"

const GIB = 2 ** 30
/** The forbidden piece behind a fast memory: 4 GiB, some more at its end, and without the pages in use. */
const FORBIDDEN = { least: 3.9 * GIB, most: 4.2 * GIB }
const PROGRAMS = 12
const headers = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp", "content-type": "text/html" }
const layout = storeLayout()
const bytes = newMemory(layout).buffer.byteLength
if (plainMemory(layout).buffer.byteLength !== bytes) throw new Error("the plain memory has another size")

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
for (const kernel of ["none", "Wasm memory", "SharedArrayBuffer"]) {
  const others = new Set(await processes())
  const browser = await webkit.launch({ executablePath: ENGINES.webkit })
  const page = await (await browser.newContext()).newPage()
  await page.goto(server.url.href)
  const own = (await processes()).filter((pid) => !others.has(pid))
  const count = async (): Promise<number> => (await Promise.all(own.map(fastMemories))).reduce((sum, found) => sum + found, 0)
  const added = async (script: string): Promise<number> => {
    const before = await count()
    await page.evaluate(script)
    return await count() - before
  }
  const pages = bytes / 65536
  const make = { none: "0", "Wasm memory": `kept.push(new WebAssembly.Memory({ initial: ${pages}, maximum: ${pages}, shared: true })), 0`, SharedArrayBuffer: `kept.push(new SharedArrayBuffer(${bytes})), 0` }[kernel]!
  const forKernel = await added(make)
  const forPrograms: number[] = []
  for (let i = 0; i < PROGRAMS; i++) forPrograms.push(await added("kept.push(new WebAssembly.Memory({ initial: 17, maximum: 1024 })), 0"))
  console.log(`${browser.version()}, kernel in ${kernel}: takes ${forKernel}; of ${PROGRAMS} programs after it ${forPrograms.filter((taken) => taken > 0).length} are fast (${forPrograms.join(" ")})`)
  await browser.close()
}
server.stop(true)
process.exit()
