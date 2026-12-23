import { describe, expect, test } from "bun:test"
import { MAX_RUNTIME_THREADS } from "../core/control/thread-limits.ts"
import {
  PageThreads,
  type ThreadComponentModule,
} from "../browser/process-broker/threads/component.ts"
import {
  ProcessThreadImages,
  type BuiltThreadImage,
} from "../browser/process-broker/threads/images.ts"
import type { ThreadLaunchHost } from "../browser/process-broker/threads/launch.ts"
import type { RuntimeChild } from "../browser/process-broker/image-records.ts"
import type { ThreadLaunchPayload } from "../proc/owner/thread-spawns.ts"

const FIRST_KEY = 100
const MAIN_IMAGE = 1
const OTHER_MAIN_IMAGE = 2
/** Long enough that no wait in these tests expires on its own. */
const HANG_CAP_MS = 60_000

function payload(ticket: number, mainImage = MAIN_IMAGE): ThreadLaunchPayload {
  return {
    ticket,
    rooted: true,
    mainImage,
    creator: mainImage,
    pid: 7,
    tid: ticket + 1,
    startArg: 0,
  }
}

/** An image that starts and never stops on its own. */
function image(key: number): BuiltThreadImage {
  return {
    key,
    admit() {},
    abort() {},
    started: Promise.resolve(true),
    stopping: new Promise(() => {}),
    stopped: new Promise(() => {}),
  }
}

/**
 * The page's thread component over a test module: its images build at once and record each build,
 * and the module loads when the test releases it.
 */
function pageThreads() {
  const built: number[] = []
  const failed: number[] = []
  const unavailable: number[] = []
  const module: ThreadComponentModule = {
    createThreadImages: () =>
      new ProcessThreadImages(
        {
          build: async (launch) => {
            built.push(launch.ticket)
            return image(FIRST_KEY + launch.ticket)
          },
        },
        {
          threadReady() {},
          threadFailed: (ticket) => failed.push(ticket),
          report: (error) => {
            throw error
          },
        },
        { stopMs: HANG_CAP_MS, exitGraceMs: HANG_CAP_MS },
      ),
    stopThreadImages: () => [],
    stopExecSiblings: async () => {},
  }
  let loading = Promise.withResolvers<ThreadComponentModule>()
  let loads = 0
  const threads = new PageThreads(
    () => ({}) as ThreadLaunchHost,
    (ticket) => unavailable.push(ticket),
    () => {
      loads++
      return loading.promise
    },
  )
  /** Hold the next load apart from the one that settled. */
  const reload = () => (loading = Promise.withResolvers<ThreadComponentModule>())
  return { threads, built, failed, unavailable, module, loading, reload, loads: () => loads }
}

/** Let every queued continuation run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

describe("the page's thread component", () => {
  test("a runtime disposed while the component loads launches nothing", async () => {
    const f = pageThreads()
    f.threads.launch(payload(0))
    f.threads.dispose()
    f.threads.launch(payload(1))
    f.loading.resolve(f.module)
    await settle()
    expect(f.built).toEqual([])
    expect(f.failed).toEqual([])
    expect(f.unavailable).toEqual([])
    expect(f.loads()).toBe(1)
  })

  test("a disposed runtime never loads the component", () => {
    const f = pageThreads()
    f.threads.dispose()
    f.threads.launch(payload(0))
    expect(f.loads()).toBe(0)
  })

  test("a component that fails to load answers each launch once and leaves nothing unhandled", async () => {
    const f = pageThreads()
    f.threads.launch(payload(0))
    f.threads.exiting(FIRST_KEY)
    f.threads.dispose()
    f.loading.reject(new Error("no thread component"))
    await settle()
    expect(f.unavailable).toEqual([0])
  })

  test("a component that failed to load loads again, and a process it left without threads stops", async () => {
    const f = pageThreads()
    const main = { ownerImage: MAIN_IMAGE } as RuntimeChild
    const stopMain = async () => {}
    f.threads.launch(payload(0))
    const stopping = f.threads.stop(main)
    const replacing = f.threads.stopSiblings(main, FIRST_KEY, stopMain)
    f.loading.reject(new Error("no thread component"))
    expect(await stopping).toEqual([])
    await replacing
    expect(await f.threads.stop(main)).toEqual([])
    f.reload().resolve(f.module)
    f.threads.launch(payload(1))
    await settle()
    expect(f.unavailable).toEqual([0])
    expect(f.built).toEqual([1])
    expect(f.loads()).toBe(2)
  })

  test("a process killed while its first create is queued has it cancelled", async () => {
    const f = pageThreads()
    // Another process fills the page, and one of its threads is leaving.
    for (let ticket = 0; ticket < MAX_RUNTIME_THREADS; ticket++)
      f.threads.launch(payload(ticket, OTHER_MAIN_IMAGE))
    f.loading.resolve(f.module)
    await settle()
    expect(f.built).toHaveLength(MAX_RUNTIME_THREADS)
    f.threads.exiting(FIRST_KEY)
    await settle()
    // This process runs no thread image yet; its first create waits for room.
    f.threads.launch(payload(MAX_RUNTIME_THREADS))
    await settle()
    expect(f.failed).toEqual([])
    f.threads.cancel({ ownerImage: MAIN_IMAGE })
    expect(f.failed).toEqual([MAX_RUNTIME_THREADS])
    expect(f.built).toHaveLength(MAX_RUNTIME_THREADS)
  })
})
