/** Says what the page before it wrote, writes something itself without a sync, and is then loaded again at once. With `looks` it writes nothing. */
import { Runtime } from "../runtime.ts"
import packed from "packed-programs"

const query = new URLSearchParams(location.search)
const turn = Number(sessionStorage.getItem("turn") ?? 0)
sessionStorage.setItem("turn", String(turn + 1))

async function report(): Promise<object> {
  const runtime = new Runtime({ programs: packed, base: "/start/", volume: "left", stay: query.has("stay") })
  const { out: had } = await runtime.sh(["-c", "cat last1 last8 2>/dev/null"])
  const readyMs = performance.now()
  if (!query.has("looks")) await runtime.sh(["-c", `for n in 1 2 3 4 5 6 7 8; do echo ${turn} >last$n; done`])
  // A first visit has nothing on the disk before this.
  await runtime.saves.promise
  const steps = runtime.marks.map(([name, at]) => `${name} ${(at - performance.timeOrigin).toFixed(0)}`).join(", ")
  return { had, readyMs, steps }
}
const post = (body: object): Promise<unknown> => fetch("/result", { method: "POST", body: JSON.stringify({ run: `${query.get("run")}-${turn}`, ...body }) })
report().then(post, (error: unknown) => post({ error: `${String(error)} ${(error as Error).stack}` }))
