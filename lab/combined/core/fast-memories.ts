/**
 * Does the kernel's memory take one of the few memories that WebKit gives 4 GiB of address space each, so that programs
 * need no bounds checks? Usage: bun fast-memories.ts. It creates memories in a page and looks at how its process grows.
 */
import { readdir, readFile } from "node:fs/promises"
import { ENGINES, PLAYWRIGHT } from "../../home/browsers.ts"
import { newMemory, plainMemory, storeLayout } from "../kernel/memory.ts"

const MIB = 2 ** 20
/** What a fast one takes at least. */
const FAST = 4096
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
async function addressSpace(pid: number): Promise<number> {
  return Number(/VmSize:\s+(\d+)/.exec(await readFile(`/proc/${pid}/status`, "utf8"))![1]) * 1024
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
  const sizes = async (): Promise<number> => (await Promise.all(own.map(addressSpace))).reduce((sum, size) => sum + size, 0)
  const grown = async (script: string): Promise<number> => {
    const before = await sizes()
    await page.evaluate(script)
    return (await sizes() - before) / MIB
  }
  const pages = bytes / 65536
  const make = { none: "0", "Wasm memory": `kept.push(new WebAssembly.Memory({ initial: ${pages}, maximum: ${pages}, shared: true })), 0`, SharedArrayBuffer: `kept.push(new SharedArrayBuffer(${bytes})), 0` }[kernel]!
  const forKernel = await grown(make)
  const forPrograms: number[] = []
  for (let i = 0; i < PROGRAMS; i++) forPrograms.push(await grown("kept.push(new WebAssembly.Memory({ initial: 17, maximum: 1024 })), 0"))
  console.log(`${browser.version()}, kernel in ${kernel}: ${forKernel.toFixed(0)} MiB; of ${PROGRAMS} programs after it ${forPrograms.filter((taken) => taken > FAST).length} are fast (${forPrograms.map((taken) => taken.toFixed(0)).join(" ")})`)
  await browser.close()
}
server.stop(true)
process.exit()
