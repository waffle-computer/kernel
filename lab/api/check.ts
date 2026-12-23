/** The page's calls in real engines. Usage: check.ts [ENGINE...] */
import { loadavg } from "node:os"
import { type Engine, openLab } from "../combined/browsers.ts"

const HANG_MS = 20_000
const HANGS = "it hangs"
/** A page that computes without a pause can't even say where it stands. */
const ANSWER_MS = 5_000
const MIB = 1024 * 1024
/** What each case of `page.ts` has to answer. */
const RIGHT: Readonly<Record<string, unknown>> = {
  "output": [{ kind: "exited", code: 3, status: 3 }, "out\n", "bad\n"],
  "pipeline": "5",
  "failures": { kind: "start-failed", code: 2, error: "ENOENT", status: null },
  "kill of a pipeline": [{ kind: "signaled", code: 9, status: 137 }, "kill"],
  "kills at any moment": 40,
  "a first start beside a busy one": "1\n2\n3\n",
  "a callback that throws": "enough",
  "files both ways": ["from the page", "from a program\n"],
  "watching": "watched",
  "many at once": true,
  "much through the page": [16 * MIB, true],
  "twice": ["Runtime was disposed while running a command", ["before", "in a hook"]],
}
const engines = (process.argv.length > 2 ? process.argv.slice(2) : ["chromium", "firefox", "webkit"]) as Engine[]
let bad = 0
/** Where the page stands: the steps of the case, what waits, who has the lock and the Web Locks, and what the tables say. */
async function explain(lab: Awaited<ReturnType<typeof openLab>>): Promise<void> {
  const said = await Promise.race([lab.call("tables"), Bun.sleep(ANSWER_MS).then(() => "the page doesn't answer")])
  console.log("load", loadavg().map((load) => load.toFixed(1)).join(" "), JSON.stringify(said, null, 1))
}
async function tryCase(lab: Awaited<ReturnType<typeof openLab>>, name: string, right: unknown): Promise<void> {
  const started = performance.now()
  const got = await Promise.race([lab.call(name), Bun.sleep(HANG_MS).then(() => HANGS)]).catch((error: Error) => error.message)
  const isRight = Bun.deepEquals(got, right)
  if (!isRight) bad++
  if (got === HANGS) await explain(lab)
  console.log(lab.engine, isRight ? "good" : "BAD ", name, `${Math.round(performance.now() - started)} ms`, isRight ? "" : JSON.stringify(got))
}
for (const engine of engines) {
  const lab = await openLab(engine, { entries: import.meta.dir })
  try {
    console.log(engine, lab.version, "times", JSON.stringify(await lab.call("times")))
    for (const [name, right] of Object.entries(RIGHT)) await tryCase(lab, name, right)
  } finally {
    await lab.close()
  }
}
console.log(bad === 0 ? "all right" : `${bad} wrong`)
process.exit(bad)
