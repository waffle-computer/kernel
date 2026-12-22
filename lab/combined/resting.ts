/** Workers that the page adds when programs compute side by side, and ends when they have rested. Usage: bun resting.ts ENGINE */
import { type Engine, openLab } from "./browsers.ts"

const [engine = "chromium"] = process.argv.slice(2) as [Engine]
const REST_MS = 600
const LIMIT_MS = 40_000
const BOOT = { workers: 4, restMs: REST_MS }
const loop = (count: number): string => `i=0; while [ $i -lt ${count} ]; do i=$((i+1)); done`
const FOUR = `for j in 1 2 3 4; do (${loop(300_000)}; echo $i) & done; wait`
const FOUR_LINES = "300000\n".repeat(4)
/** `cat` waits for the second loop, in a Worker of its own, for longer than Workers may rest. */
const WAITING = `(${loop(100_000)}) & (${loop(1_500_000)}; echo x) | (cat; echo got); wait`
/** Loops that are typed at a prompt, which then stays there for longer than Workers may rest. */
const IN_BACKGROUND = `(${loop(1_500_000)}) &`
const AT_PROMPT = { compile: [], instance: [], restMs: 2.5 * REST_MS, lines: 2 }

const lab = await openLab(engine)
let bad = 0
function expect(what: string, isRight: boolean, got: unknown = ""): void {
  if (!isRight) bad++
  console.log(engine, isRight ? "right" : "WRONG", what, isRight ? "" : JSON.stringify(got))
}
const workers = (): Promise<number> => lab.call<number>("workers")
async function sh(script: string): Promise<string> {
  const run = lab.call<{ out: string; err: string }>("sh", script).then(({ out, err }) => out + err, String)
  const got = await Promise.race([run, Bun.sleep(LIMIT_MS)])
  return got ?? `HANG ${await lab.call("whereabouts")}`
}
async function until(isDone: () => Promise<boolean>): Promise<boolean> {
  for (const end = performance.now() + LIMIT_MS; performance.now() < end; await Bun.sleep(50)) if (await isDone()) return true
  return false
}
const isWhole = async (): Promise<boolean> => (await lab.call<string[]>("pageAudit")).length === 0

console.log(engine, lab.version)
for (const volume of [undefined, "resting"]) {
  const where = volume ? "with a disk" : "in memory"
  await lab.reload()
  await lab.call("boot", { ...BOOT, volume })
  expect(`short commands add no Worker, ${where}`, (await sh("for j in 1 2 3; do clear >/dev/null & done; wait; echo ok | cat")) === "ok\n" && (await workers()) === 1, await workers())
  const added = async (): Promise<number> => (await lab.call<number[]>("added")).length
  for (const round of [1, 2]) {
    const before = await added()
    const got = await sh(FOUR)
    const more = (await added()) - before
    expect(`four loops add Workers, round ${round}`, got === FOUR_LINES && more > 0, { got, more })
    expect("they end when they have rested", await until(async () => (await workers()) === 1), await workers())
    expect("and leave the tables right", await isWhole(), await lab.call("pageAudit"))
  }
  const started = performance.now()
  const got = await sh(WAITING)
  const ms = performance.now() - started
  expect("a Worker with a program that waits does not end", got === "x\ngot\n", got)
  if (ms < 2 * REST_MS) console.log(engine, `the loop took only ${ms.toFixed(0)} ms, so that says little`)
  await until(async () => (await workers()) === 1)
  const before = await added()
  // The shell leaves after the second line, so the first loop has had that long with a shell at its prompt beside it.
  const shell = lab.call("firstLine", IN_BACKGROUND, AT_PROMPT)
  await Bun.sleep(4 * REST_MS)
  const live = await workers()
  const more = (await added()) - before
  await shell
  expect("a spare Worker stays while a loop runs in the background of a prompt", live === 2 && more === 1, { live, more })
}

await lab.reload()
await lab.call("boot", BOOT)
await lab.run(() => {
  const Real = Worker
  globalThis.Worker = new Proxy(Real, { construct: () => new Real(URL.createObjectURL(new Blob([""]))) })
})
expect("programs go on when an added Worker never gets ready", (await sh(FOUR)) === FOUR_LINES)
await lab.reload()
await lab.call("boot", BOOT)
await lab.run(() => {
  globalThis.Worker = class {
    constructor() {
      throw new Error("no more Workers, says the test")
    }
  } as never
})
expect("and when none can be started", (await sh(FOUR)) === FOUR_LINES && (await workers()) === 1)
expect("with the tables right", await isWhole(), await lab.call("pageAudit"))
await Promise.race([lab.close(), Bun.sleep(5000)])
process.exit(bad)
