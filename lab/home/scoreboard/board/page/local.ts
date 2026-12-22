import type { CaseId } from "../lib/cases.ts"
import { type GuestAdapter, runCases } from "./suite.ts"

interface PageReport {
  run: string
  target: string
  [key: string]: unknown
}

const query = new URLSearchParams(location.search)
const target = location.pathname.split("/")[2]!
const run = query.get("run") ?? "adhoc"
const cases = (query.get("cases") ?? "").split(",").filter(Boolean) as CaseId[]
const samples = Number(query.get("samples") ?? 5)
const status = document.querySelector("#status")!
const report: PageReport = { run, target }

function post(path: string, body: unknown): Promise<unknown> {
  return fetch(path, { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } })
}
function progress(note: string): void {
  status.textContent = note
  void post("/progress", { run, target, note }).catch(() => {})
}
function describe(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}\n${error.stack ?? ""}`
  return String(error)
}

const pageErrors: string[] = []
addEventListener("error", (event) => pageErrors.push(`error: ${event.message} ${event.filename}:${event.lineno}`))
addEventListener("unhandledrejection", (event) => pageErrors.push(`unhandledrejection: ${describe(event.reason)}`))

/** Browsers slow a page that is hidden or behind another window, so every report says whether that happened. */
const visibility: string[] = []
const noteVisibility = (): void => {
  visibility.push(`${Math.round(performance.now())} ms: ${document.visibilityState}, ${document.hasFocus() ? "focused" : "not focused"}`)
}
noteVisibility()
document.addEventListener("visibilitychange", noteVisibility)
/** A fixed piece of main-thread work. If the later value is much larger, the machine or browser slowed down. */
function calibrate(): number {
  const start = performance.now()
  let x = 1
  for (let i = 0; i < 30_000_000; i++) x = (x * 48_271) % 2_147_483_647
  return x > 0 ? performance.now() - start : -1
}

/** On an iPhone nobody drives the page, so it asks the server where to go once this step is over. */
function followPlan(): void {
  void fetch(`/next?run=${run}`)
    .then((r) => r.text())
    .then((url) => location.replace(url))
}
const BOOT_GRACE_MS = 200_000
if (query.get("auto")) setTimeout(followPlan, BOOT_GRACE_MS)

/** A hang is a result too, so each step gets a deadline and says where it stopped. */
const BOOT_LIMIT_MS = 150_000
const PREPARE_LIMIT_MS = 600_000
async function within(work: Promise<void>, limitMs: number, what: () => string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const expiry = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what()} did not finish in ${limitMs} ms`)), limitMs)
  })
  await Promise.race([work, expiry]).finally(() => clearTimeout(timer))
}
async function prepareWithin(guest: GuestAdapter): Promise<void> {
  let last = "nothing"
  const note = (text: string): void => {
    last = `${text} at ${Math.round(performance.now())} ms`
    progress(`prepare: ${last}`)
  }
  await within(guest.prepare(note), PREPARE_LIMIT_MS, () => `installing the inputs, last seen at "${last}",`)
}

async function main(): Promise<void> {
  Object.assign(report, {
    userAgent: navigator.userAgent,
    isolated: crossOriginIsolated,
    jspi: "Suspending" in WebAssembly,
    hardwareConcurrency: navigator.hardwareConcurrency,
  })
  const mod = (await import(`/js/${target}.js`)) as { createAdapter: (q: URLSearchParams) => GuestAdapter }
  const guest = mod.createAdapter(query)
  report.meta = guest.meta
  report.importedMs = performance.now()
  await within(guest.boot(), BOOT_LIMIT_MS, () => "boot")
  report.bootMs = performance.now()
  report.bootEpochMs = performance.timeOrigin + performance.now()
  await post("/booted", report)
  // The host may hold the page here to sample memory at the prompt.
  if (query.get("hold")) await fetch(`/hold?run=${run}`)
  if (cases.length > 0) {
    progress("prepare")
    report.calibrationMs = [calibrate()]
    await prepareWithin(guest)
    report.cases = await runCases(guest, cases, samples, progress)
    noteVisibility()
    ;(report.calibrationMs as number[]).push(calibrate())
  }
  if (query.get("settle")) await guest.dispose?.()
}

main()
  .catch((error: unknown) => {
    report.error = describe(error)
  })
  .then(async () => {
    report.pageErrors = pageErrors
    report.visibility = visibility
    status.textContent = report.error ? `FAILED ${String(report.error)}` : "DONE"
    await post("/result", report)
    if (query.get("auto")) followPlan()
  })
