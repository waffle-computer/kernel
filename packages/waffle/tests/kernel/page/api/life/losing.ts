/** Pages that are closed before their disk has everything, and what the next one tells of them. The suite `page-life` uses this too. */
import type { PageView } from "../../../../../kernel/page/api/life/parking.ts"
import { createRuntime } from "../../../../../kernel/page/api/start.ts"
import type { ChangesLostError } from "../../../../../kernel/page/types/files.ts"
import type { Runtime, RuntimeOptions } from "../../../../../runtime.ts"
import { sleep } from "../case.ts"
import { sh } from "./in-page.ts"
import {
  deadDisk,
  failingDisk,
  fullDisk,
  hangingDisk,
  inVolume,
  MARK,
  slowDisk,
  until,
} from "./tools.ts"

export const FIRST = "saved\n"
export const SECOND = `${MARK}\n`
/** The kernel's clock and the page's differ by less than this. */
const CLOCK_MS = 100
const DISKS = {
  dead: deadDisk,
  full: fullDisk,
  hanging: hangingDisk,
  slow: slowDisk,
  failsAndHasIt: () => failingDisk(true),
  failsWithoutIt: () => failingDisk(false),
} as const
type Disk = keyof typeof DISKS

/** By the clock of the page that is closed. */
export interface Times {
  readonly begun: number
  readonly saved: number
  readonly changed: number
}
export interface Told {
  /** What the page's `onError` heard, in words. */
  readonly heard: readonly string[]
  /** What there is of both files. */
  readonly found: string
}

/** Anything else than a loss stays as it is, and makes the case wrong. */
function inWords(error: unknown, times: Times | undefined): string {
  const { name, workspace, since, until: end } = error as ChangesLostError
  if (name !== "ChangesLostError") return String(error)
  if (since === 0) return `lost everything of ${workspace}`
  if (!times) return `lost something of ${workspace}`
  const { begun, saved, changed } = times
  const isRight =
    since > begun - CLOCK_MS && since < saved + CLOCK_MS && end > changed - CLOCK_MS && end > since
  return isRight
    ? `lost the last change of ${workspace}`
    : `lost ${workspace} from ${since} to ${end}, not ${JSON.stringify(times)}`
}
/** What pages have noted about this volume, and nobody has told yet. */
export const notesOf = (volume: string): string[] =>
  Array.from(localStorage, (_, i) => localStorage.key(i) ?? "").filter((key) =>
    key.endsWith(`:${volume}`),
  )
/** The next page, once it can have the volume. `times` are those of the page before it. */
export class NextPage {
  readonly heard: string[] = []
  readonly runtime: Runtime
  constructor(
    private readonly volume: string,
    times?: Times,
  ) {
    this.runtime = createRuntime(
      inVolume(volume, {
        workspaceOwnership: { onBusy: "wait" },
        onError: (error) => void this.heard.push(inWords(error, times)),
      }),
    )
  }
  async told(): Promise<Told> {
    const found = await sh(this.runtime, "cat /work/first /work/second 2>/dev/null")
    // A note goes in the turn in which the page hears of the loss, and at once when there is none.
    if (!(await until(() => notesOf(this.volume).length === 0))) this.heard.push("a note is left")
    return { heard: this.heard, found }
  }
}

const onDisk = (volume: string, disk: Disk): RuntimeOptions =>
  inVolume(volume, { workers: { disk: () => DISKS[disk]() } })
async function changeIn(runtime: Runtime): Promise<Times> {
  await runtime.filesystem.ready()
  const begun = Date.now()
  await sh(runtime, "echo old >/tmp/old; echo saved >/work/first; sync")
  const saved = Date.now()
  await sleep(2 * CLOCK_MS)
  const changed = Date.now()
  await sh(runtime, `echo ${MARK} >/work/second`)
  return { begun, saved, changed }
}
const pageIn = (window: Window): LosingPage | undefined =>
  (window as unknown as { readonly losing?: LosingPage }).losing

const losing = {
  /** Starts, and changes nothing itself. */
  async start(volume: string, disk: Disk, view?: PageView): Promise<Runtime> {
    const runtime = createRuntime(onDisk(volume, disk), undefined, view)
    await runtime.filesystem.ready()
    return runtime
  },
  /** Saves one file, and one that the next start throws away. Then it makes another one that this disk doesn't take, or not in time. */
  change(volume: string, disk: Disk, view?: PageView): Promise<Times> {
    return changeIn(createRuntime(onDisk(volume, disk), undefined, view))
  },
  /** The same, and then this disk fails for good. From then on no program can add anything. */
  async changeAndFail(volume: string, disk: Disk): Promise<Times> {
    const runtime = createRuntime(onDisk(volume, disk))
    const times = await changeIn(runtime)
    const said = await sh(runtime, "sync; (echo late >/work/late) 2>/dev/null || echo failed")
    if (said !== "failed\n") throw new Error("the disk still takes something")
    return times
  },
  /** Another window does so, and is closed. */
  async changeInWindow(volume: string): Promise<Times> {
    const other = open(location.href)
    if (!other) throw new Error("the browser opened no window")
    if (!(await until(() => pageIn(other) !== undefined))) throw new Error("it did not load")
    const times = await pageIn(other)!.change(volume, "hanging")
    other.close()
    if (!(await until(() => other.closed))) throw new Error("the window is still open")
    return times
  },
  async told(volume: string, times: Times): Promise<Told> {
    const next = new NextPage(volume, times)
    try {
      return await next.told()
    } finally {
      await next.runtime.dispose()
    }
  },
}
export type LosingPage = typeof losing
Object.assign(globalThis, { losing })

/** What a frame can do, which is another page for the browser. */
export const losingIn = (window: Window): LosingPage => pageIn(window)!
