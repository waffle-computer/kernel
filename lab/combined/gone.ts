/**
 * Whether the page is right about which Workers live. Usage: bun gone.ts ENGINE
 * 1. WebKit suspends the page and ends all its lock requests, while the page waits for a Worker's end.
 * 2. The site's data is cleared. In Chromium, new Workers of this page then have other Web Locks than the page.
 * 3. A Worker fails while it starts.
 */
import { type Engine, openLab } from "./browsers.ts"

const [engine = "chromium"] = process.argv.slice(2) as [Engine]
const LIMIT_MS = 15_000
const RELOAD = "needs a reload"
const TOGETHER = 12
const NO_ANSWER = "NO ANSWER"
const lab = await openLab(engine)
let bad = 0

async function said(work: Promise<unknown>): Promise<string> {
  const late = Bun.sleep(LIMIT_MS).then(() => NO_ANSWER)
  return Promise.race([work.then((value) => JSON.stringify(value) ?? "done", (error: unknown) => String(error).split("\n")[0]!), late])
}
function expect(what: string, isRight: boolean, got: unknown): void {
  if (!isRight) bad++
  console.log(engine, isRight ? "right" : "WRONG", what, isRight ? "" : JSON.stringify(got))
}
const echo = async (word: string): Promise<boolean> => (await said(lab.call("sh", `echo ${word} | cat`))).includes(word)
const audit = (): Promise<string> => said(lab.call("pageAudit"))

console.log(engine, lab.version)
await lab.call("boot", { workers: 4, warm: 3, volume: "gone", host: { spread: "stages" } })
for (const [number, isMarked] of [[1, true], [2, false]] as const) {
  const burial = await said(lab.call("killSuspended", number, isMarked))
  expect(`a page suspended while it ends a Worker (${isMarked ? "marked" : "not marked"}) still gets its proof`, burial.includes("goneMs"), burial)
  const started = await said(lab.call("start", number))
  expect("the number is used again after that", started === "done" && (await lab.call<boolean>("seesAlive", number)), started)
}
expect("programs run and the tables are right", (await echo("suspended")) && (await audit()) === "[]", await audit())
await lab.call("suspend")
const told = await said(lab.call("killDisk"))
expect("the end of the disk Worker is still noticed", told === "done", told)

await lab.reload()
await lab.call("boot", { workers: 4, warm: 2, host: { spread: "stages" } })
// A page keeps the set of locks that it used first. One with a disk has used them long before a clear.
expect("the page sees that a Worker lives", await lab.call<boolean>("seesAlive", 1), false)
await lab.run(async () => (await fetch("/clear")).text())
expect("it still does after a clear", await lab.call<boolean>("seesAlive", 1), false)
const afterClear = await said(lab.call("start", 2))
const isStarted = afterClear === "done"
expect("a Worker started after a clear runs only if the page can see that it lives", isStarted ? await lab.call<boolean>("seesAlive", 2) : afterClear.includes(RELOAD), afterClear)
console.log(engine, "after a clear, a new Worker", isStarted ? "starts" : "is refused")
expect("programs go on after a clear", await echo("cleared"), "no answer")
const kill = await said(lab.call("kill", 1, true))
expect("a Worker from before the clear can be ended", kill.includes("goneMs"), kill)
expect("the tables are right", (await audit()) === "[]", await audit())
if (!isStarted) {
  const answers = await Promise.all(Array.from({ length: TOGETHER }, (_, i) => said(lab.call("start", 5 + i))))
  expect("nor any of several that start together", answers.every((answer) => answer.includes(RELOAD)), answers)
}
const again = await said(lab.call("boot", { workers: 2, volume: "gone" }))
expect("a new system on this page starts or asks for a reload", isStarted ? Number(again) > 0 : again.includes(RELOAD), again)
await lab.reload()
const reloaded = await said(lab.call("boot", { workers: 2, volume: "gone" }))
expect("it starts after a reload", Number(reloaded) > 0 && (await echo("reloaded")), reloaded)
const failed = await said(lab.call("boot", { workers: 1, host: { failing: "fails as asked" } }))
expect("a system whose first Worker fails says why", failed.includes("fails as asked"), failed)
const after = await said(lab.call("boot", { workers: 2 }))
expect("another one starts on the same page", Number(after) > 0 && (await echo("after")), after)
await lab.reload()
await lab.call("boot", { workers: 2, volume: "gone" })
const cleared = await said(lab.run(async () => (await fetch("/clear")).text()))
expect("a clear ends while the volume is open and its disk Worker sleeps", cleared !== NO_ANSWER, cleared)
await Promise.race([lab.close(), Bun.sleep(5000)])
process.exit(bad)
