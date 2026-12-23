/** The measured page. It is the same for every system: one script, which starts the system as its first act. */
import type { Guest } from "./guest.ts"

const REST_MS = 1000
const REPEATS = 5
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export async function measurePage(makeGuest: (query: URLSearchParams) => Guest): Promise<void> {
  const query = new URLSearchParams(location.search)
  const report: Record<string, unknown> = { run: query.get("run"), scriptMs: performance.now() }
  // Tasks that hold the page up. Only Chromium reports them.
  const long: number[] = []
  if (PerformanceObserver.supportedEntryTypes.includes("longtask")) {
    new PerformanceObserver((list) => long.push(...list.getEntries().map(({ duration }) => Math.round(duration)))).observe({ type: "longtask", buffered: true })
  }
  try {
    const guest = makeGuest(query)
    report.meta = guest.meta
    await guest.boot()
    report.echoMs = performance.now()
    if (query.get("hold")) {
      await post("/booted", report)
      await fetch(`/hold?run=${report.run}`)
    }
    const external = async (): Promise<number> => {
      const started = performance.now()
      const text = await guest.external()
      if (!text.includes("\x1b[")) throw new Error(`clear printed ${JSON.stringify(text)}`)
      return performance.now() - started
    }
    report.firstTookMs = await external()
    report.externalMs = performance.now()
    report.secondTookMs = await external()
    await guest.settled?.()
    report.settledMs = performance.now()
    // What somebody feels who types a command now and then.
    const rested: number[] = []
    for (let i = 0; i < REPEATS; i++) {
      await sleep(i === 0 ? REST_MS : REST_MS / REPEATS)
      rested.push(await external())
    }
    report.restedMs = rested
    report.origin = performance.timeOrigin
    report.marks = guest.marks?.()
    report.resources = performance.getEntriesByType("resource").map((entry) => {
      const { name, startTime, responseEnd, transferSize } = entry as PerformanceResourceTiming
      return [name.replace(/^.*\/\/[^/]*/, "").slice(0, 60), Math.round(startTime), Math.round(responseEnd), transferSize]
    })
  } catch (error) {
    report.error = `${String(error)}\n${(error as Error).stack ?? ""}`
  }
  report.longTasks = long
  await post("/result", report)
}
const post = (path: string, body: unknown): Promise<unknown> => fetch(path, { method: "POST", body: JSON.stringify(body) })
