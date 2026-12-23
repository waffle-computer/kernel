/** Scripts about files, processes and `/proc`, in every way that the new kernel can run. */
import { EXEC_CASES } from "../../../../../lab/combined/exec-cases.ts"
import { FILE_CASES } from "../../../../../lab/combined/file-cases.ts"
import { PROC_CASES } from "../../../../../lab/combined/proc-cases.ts"
import type { SlotCounts } from "../../../../../lab/combined/slots.ts"
import { STARTER_CASES } from "../../../../../lab/combined/starter-cases.ts"
import { VFORK_CASES } from "../../../../../lab/combined/vfork-cases.ts"
import { CASES } from "../../../../../lab/home/cases.ts"
import { kernelGuests, USUAL } from "../runner/kernel-guests.ts"
import { type BootOptions, KernelPage } from "../runner/kernel-page.ts"
import { When } from "../runner/names.ts"
import { newLibrary } from "../runner/places.ts"
import { Site } from "../runner/sites.ts"
import { BROWSERS, MINUTE_MS, ONLY_NEW, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"
import { named, runInPage } from "./script-cases.ts"

const FOUR = { workers: 4, warm: 4 }
const WAYS: Readonly<Record<string, BootOptions>> = {
  one: { host: { spread: "none" } },
  /** Every instance that is kept is compared with one that never ran. */
  "one-checked": { host: { spread: "none", checked: true } },
  "busy-checked": { ...FOUR, host: { spread: "busy", checked: true } },
  "one-opfs": { volume: "scripts", host: { spread: "none" } },
  busy: { ...FOUR, host: { spread: "busy" } },
  /** What a page gets when it asks for nothing: one Worker, and others when programs compute side by side. */
  usual: {},
  "usual-opfs": { volume: "scripts", host: { checked: true } },
  "stages-opfs": { ...FOUR, volume: "scripts", host: { spread: "stages" } },
  /** Each program has a Worker, which stops while the program waits. That needs no JSPI. */
  park: { workers: 24, warm: 6, wait: "park", host: { spread: "none" } } as BootOptions,
  "park-opfs": {
    workers: 24,
    warm: 6,
    wait: "park",
    volume: "scripts",
    host: { spread: "stages" },
  } as BootOptions,
}
const GROUPS = { shell: CASES, files: FILE_CASES, proc: PROC_CASES }
/** Today's C library changes arguments that are not text, sorts the environment and has no `vfork`. */
const NEEDS_NEW_LIBRARY = { exec: EXEC_CASES, vfork: VFORK_CASES, starter: STARTER_CASES }
/** So many at least, or the comparison did not take place. */
const COMPARED = 100

async function scripts(run: TestRun): Promise<void> {
  const { part, wanted, done } = run.plan
  const groups = newLibrary() ? { ...GROUPS, ...NEEDS_NEW_LIBRARY } : GROUPS
  if (!newLibrary()) run.note("exec, vfork and starter not run: they need the new C library")
  const page = await runInPage(run, named(part, groups), async () => {
    const opened = await KernelPage.open(run)
    await opened.boot(WAYS[part])
    return opened
  })
  if (!page || !part.endsWith("checked")) return
  const isWhole = wanted.length === 0 && done.length === 0
  await run.test(`${part}: programs whose memory was kept are like new`, async () => {
    const { wrong, checked } = await page.call<SlotCounts>("leftovers")
    if (isWhole && checked < COMPARED) return `only ${checked} were compared`
    return wrong.join("\n")
  })
}
const suite: Suite = {
  about: "Scripts about files, processes and /proc, in every way that the kernel can run",
  engines: BROWSERS,
  kernels: ONLY_NEW,
  usesNewLibrary: true,
  parts: Object.keys(WAYS),
  limitMs: 5 * MINUTE_MS,
  when: When.Change,
  site: () => Site.New,
  guests: () => kernelGuests(...USUAL),
  run: scripts,
}
export default suite
