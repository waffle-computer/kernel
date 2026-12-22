/**
 * Which out-of-bounds accesses does Chromium turn into a trap, and which take the page down? A blank page and a tiny module,
 * with nothing of this prototype. Usage: bun trap-page.ts
 */
import { ENGINES, OLDER_CHROMIUM, PLAYWRIGHT } from "./browsers.ts"

const I32 = 0x7f
const STEP = 16
const LAST_CALL = 0
const section = (id: number, body: readonly number[]): number[] => [id, body.length].concat(body)
const Access = { load: [0x20, 0, 0x28, 2, 0, 0x1a], store: [0x20, 0, 0x41, 0, 0x36, 2, 0] } as const
type Kind = keyof typeof Access
/** `f(at, calls)` touches `at` and, while calls are left, calls itself with `at - 16`. */
function moduleBytes(kind: Kind): number[] {
  const code = [0].concat(Access[kind], [0x20, 1, 0x45, 0x04, I32, 0x41, 1, 0x05, 0x20, 0, 0x41, STEP, 0x6b, 0x20, 1, 0x41, 1, 0x6b, 0x10, 0, 0x20, 0, 0x6a, 0x0b, 0x0b])
  return [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0].concat(
    section(1, [1, 0x60, 2, I32, I32, 1, I32]),
    section(3, [1, 0]),
    section(5, [1, 0, 64]),
    section(7, [1, 1, 0x66, 0, 0]),
    section(10, [1, code.length].concat(code)),
  )
}
const BEYOND = 65_536
const HIGH = -16
const CASES: readonly (readonly [Kind, number, number])[] = (["load", "store"] as const).flatMap((kind) => [
  [kind, BEYOND, LAST_CALL], [kind, HIGH, LAST_CALL], [kind, 10 * STEP - STEP, 10], [kind, 0, LAST_CALL],
] as const)
const flag = (text: string): readonly string[] => [`--js-flags=${text}`]
const CACHE = "/work/cache/ms-playwright"
const BUILDS: readonly (readonly [string, string, readonly string[]])[] = [
  ["headless shell", ENGINES.chromium, []],
  ["headless shell, checks in code", ENGINES.chromium, flag("--wasm-enforce-bounds-checks")],
  ["headless shell, trap handler off", ENGINES.chromium, ["--disable-features=WebAssemblyTrapHandler"]],
  ["headless shell, V8's own signal handler", ENGINES.chromium, ["--disable-in-process-stack-traces"]],
  ["headless shell, older", OLDER_CHROMIUM, []],
  ["whole browser, older", `${CACHE}/chromium-1255/chrome-linux64/chrome`, ["--headless=new"]],
]
const playwright = await import(PLAYWRIGHT)
for (const [name, executablePath, args] of BUILDS) {
  if (!(await Bun.file(executablePath).exists())) {
    console.log(name, "| not installed")
    continue
  }
  const browser = await playwright.chromium.launch({ executablePath, args: Array.from(args) })
  for (const [kind, at, calls] of CASES) {
    const page = await browser.newPage()
    const run = page.evaluate(([bytes, from, left]: [number[], number, number]) => {
      const f = new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array(bytes))).exports.f as (at: number, calls: number) => number
      try {
        return `returned ${f(from, left)}`
      } catch (error) {
        return `${(error as Error).name}: ${(error as Error).message}`
      }
    }, [moduleBytes(kind), at, calls] as [number[], number, number])
    const result = await run.catch((error: unknown) => `PAGE GONE ${String(error).split("\n")[0]!.slice(0, 80)}`)
    console.log(browser.version(), name, "|", kind, "at", at, "calls", calls, "|", result)
    await page.close().catch(() => undefined)
  }
  await browser.close()
}
process.exit(0)
