/**
 * What it costs to leave a program and come back, without any work done there: to a JavaScript function, and to a
 * function of another Wasm module. Both from the ordinary stack and from one that can be suspended, on which programs
 * run where the engine has JSPI. Usage: bun crossing.ts ENGINE...
 */
import { ENGINES, PLAYWRIGHT } from "../../home/browsers.ts"
import { FIREFOX_PREFS } from "../browsers.ts"

const CALLER = `(module (import "m" "f" (func $f (param i32 i32 i32) (result i32)))
  (func (export "run") (param $n i32) (result i32) (local $sum i32)
    (loop $again
      (local.set $sum (i32.add (local.get $sum) (call $f (local.get $n) (i32.const 1) (i32.const 2))))
      (br_if $again (local.tee $n (i32.sub (local.get $n) (i32.const 1)))))
    (local.get $sum)))`
/** Loads a word and adds to it. A function that does nothing at all may be left out by a compiler. */
const CALLEE = `(module (import "m" "memory" (memory 1 1 shared))
  (func (export "f") (param i32 i32 i32) (result i32)
    (i32.add (i32.load offset=64 (i32.shl (i32.and (local.get 0) (i32.const 255)) (i32.const 2))) (i32.add (local.get 1) (local.get 2)))))`
async function binary(text: string): Promise<string> {
  const made = Bun.spawn(["mise", "x", "wasm-tools@1.264.0", "--", "wasm-tools", "parse", "-"], { stdin: new Blob([text]), stdout: "pipe" })
  const bytes = await new Response(made.stdout).bytes()
  if ((await made.exited) !== 0) throw new Error("wasm-tools failed")
  return bytes.toBase64()
}
const CALLS = 200_000
const TIMES = 41

/** In the browser's Worker. */
const worker = `
const bytes = (text) => new WebAssembly.Module(Uint8Array.from(atob(text), (c) => c.charCodeAt(0)))
const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true })
const words = new Int32Array(memory.buffer)
const caller = bytes("${await binary(CALLER)}")
const inWasm = new WebAssembly.Instance(bytes("${await binary(CALLEE)}"), { m: { memory } }).exports.f
const run = (f) => new WebAssembly.Instance(caller, { m: { f } }).exports.run
const cases = {
  "to JavaScript": run((a, b, c) => (words[16 + (a & 255)] + b + c) | 0),
  "to another Wasm module": run(inWasm),
}
if (WebAssembly.promising) for (const [name, call] of Object.entries(cases)) cases[name + ", can be suspended"] = WebAssembly.promising(call)
onmessage = async () => {
  const found = {}
  for (const call of Object.values(cases)) for (let i = 0; i < 20; i++) await call(${CALLS})
  for (let time = 0; time < ${TIMES}; time++) {
    for (const [name, call] of Object.entries(cases)) {
      const from = performance.now()
      const sum = call(${CALLS})
      if (typeof sum !== "number") await sum
      ;(found[name] ??= []).push((performance.now() - from) * 1e6 / ${CALLS})
    }
  }
  postMessage(found)
}`
const headers = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" }
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(request) {
    const isWorker = new URL(request.url).pathname === "/worker.js"
    return new Response(isWorker ? worker : "<!doctype html>", { headers: { ...headers, "content-type": isWorker ? "text/javascript" : "text/html" } })
  },
})
const playwright = await import(PLAYWRIGHT)
const table: Record<string, Record<string, string>> = {}
for (const engine of process.argv.slice(2) as (keyof typeof ENGINES)[]) {
  const browser = await playwright[engine].launch({ executablePath: ENGINES[engine], ...(engine === "firefox" && { firefoxUserPrefs: FIREFOX_PREFS }) })
  const page = await (await browser.newContext()).newPage()
  await page.goto(server.url.href)
  const found = (await page.evaluate(`new Promise((done, failed) => { const worker = new Worker("/worker.js"); worker.onmessage = ({ data }) => done(data); worker.onerror = (event) => failed(event.message); worker.postMessage(0) })`)) as Record<string, number[]>
  for (const [name, all] of Object.entries(found)) {
    const sorted = all.toSorted((a, b) => a - b)
    const at = (part: number): string => sorted[Math.floor(part * (sorted.length - 1))]!.toFixed(1)
    ;(table[name] ??= {})[`${engine} ${browser.version()}`] = `${at(0.5)} (${at(0.05)} to ${at(0.95)})`
  }
  await browser.close()
}
console.log(`ns per call: median (5% to 95%) of ${TIMES} times ${CALLS} calls`)
console.table(table)
server.stop(true)
process.exit()
