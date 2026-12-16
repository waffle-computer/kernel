import { describe, expect, test } from "bun:test"
import { MAX_PROCESS_THREADS, MAX_RUNTIME_THREADS } from "../core/control/thread-limits.ts"
import {
  ProcessThreadImages,
  type BuiltThreadImage,
  type ThreadImageSteps,
  type ThreadImageWaits,
} from "../browser/process-broker/threads/images.ts"
import type { ThreadLaunchPayload } from "../proc/owner/thread-spawns.ts"
import {
  SharedMemoryAdmissionError,
  SharedMemoryRefusalKind,
} from "../memory/shared-memory-refusal.ts"
import { bytes } from "../memory/platform.ts"
import { ProcessErrno, ProcessError } from "../proc/types.ts"

const FIRST_KEY = 100
const MAIN_IMAGE = 1
const OTHER_MAIN_IMAGE = 2
/** Long enough that a test only passes when a stop, not the stop wait, ends a queued launch. */
const HANG_CAP_MS = 60_000
/** Short enough to run the expiry in a unit test. */
const SHORT_WAIT_MS = 20

function payload(ticket: number): ThreadLaunchPayload {
  return {
    ticket,
    rooted: true,
    mainImage: MAIN_IMAGE,
    creator: MAIN_IMAGE,
    pid: 7,
    tid: ticket + 1,
    startArg: 0,
  }
}

/** A built image the test drives: it records admit and abort, and settles start and stop on cue. */
function image(key: number, options: { readonly admitThrows?: boolean } = {}) {
  const started = Promise.withResolvers<boolean>()
  const stopping = Promise.withResolvers<void>()
  const stopped = Promise.withResolvers<void>()
  const calls: string[] = []
  const built: BuiltThreadImage = {
    key,
    admit() {
      calls.push("admit")
      if (options.admitThrows) throw new Error("admission failed")
    },
    abort() {
      calls.push("abort")
    },
    started: started.promise,
    stopping: stopping.promise,
    stopped: stopped.promise,
  }
  return { built, calls, started, stopping, stopped }
}

/** Waits no test outlasts, unless it shortens one. */
const LONG_WAITS: ThreadImageWaits = { stopMs: HANG_CAP_MS, exitGraceMs: HANG_CAP_MS }

function component(build: ThreadImageSteps["build"], waits: Partial<ThreadImageWaits> = {}) {
  const replies = { ready: [] as number[], failed: [] as number[], reported: [] as unknown[] }
  const threads = new ProcessThreadImages(
    { build },
    {
      threadReady: (key) => replies.ready.push(key),
      threadFailed: (ticket) => replies.failed.push(ticket),
      report: (error) => replies.reported.push(error),
    },
    { ...LONG_WAITS, ...waits },
  )
  return { threads, replies }
}

/** A component running `MAX_RUNTIME_THREADS` images, each built image kept by its ticket. */
async function fullPage(waits: Partial<ThreadImageWaits> = {}) {
  const images = new Map<number, ReturnType<typeof image>>()
  const parts = component(async (launch) => {
    const entry = image(FIRST_KEY + launch.ticket)
    images.set(launch.ticket, entry)
    return entry.built
  }, waits)
  for (let ticket = 0; ticket < MAX_RUNTIME_THREADS; ticket++) parts.threads.launch(payload(ticket))
  await settle()
  expect(parts.threads.running).toBe(MAX_RUNTIME_THREADS)
  return { ...parts, images }
}

/** Let every queued continuation run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

describe("page thread images", () => {
  test("a started image answers ready; one that stops first answers nothing", async () => {
    const images = [image(FIRST_KEY), image(FIRST_KEY + 1)]
    const { threads, replies } = component(async (launch) => images[launch.ticket]!.built)
    threads.launch(payload(0))
    threads.launch(payload(1))
    await settle()
    expect(images.map((entry) => entry.calls)).toEqual([["admit"], ["admit"]])

    images[0]!.started.resolve(true)
    images[1]!.started.resolve(false)
    await settle()
    expect(replies.ready).toEqual([FIRST_KEY])
    expect(replies.failed).toEqual([])
  })

  test("a build that throws reports the ticket failed and frees its place", async () => {
    const { threads, replies } = component(async () => {
      throw new Error("no park lane")
    })
    threads.launch(payload(5))
    await settle()
    expect(replies.failed).toEqual([5])
    expect(replies.reported).toHaveLength(1)
    expect(threads.running).toBe(0)
  })

  test("an image that cannot be admitted is reported failed and aborted", async () => {
    const refused = image(FIRST_KEY, { admitThrows: true })
    const { threads, replies } = component(async () => refused.built)
    threads.launch(payload(3))
    await settle()
    expect(replies.failed).toEqual([3])
    expect(refused.calls).toEqual(["admit", "abort"])
    expect(threads.running).toBe(0)
  })

  test("the page holds two full processes of threads, so one process never takes every image", () => {
    expect(MAX_RUNTIME_THREADS).toBe(2 * MAX_PROCESS_THREADS)
  })

  test("with nothing leaving, a launch past the runtime cap fails at once", async () => {
    const { threads, replies, images } = await fullPage()
    threads.launch(payload(MAX_RUNTIME_THREADS))
    expect(replies.failed).toEqual([MAX_RUNTIME_THREADS])
    expect(replies.reported).toEqual([])
    expect(threads.queued).toBe(0)
    images.get(0)!.stopped.resolve()
    await settle()
    expect(images.has(MAX_RUNTIME_THREADS)).toBe(false)
  })

  test("a launch at the runtime cap waits for an image whose thread announced its exit", async () => {
    const { threads, replies, images } = await fullPage()
    threads.exiting(FIRST_KEY)
    threads.launch(payload(MAX_RUNTIME_THREADS))
    expect(threads.queued).toBe(1)
    images.get(0)!.stopped.resolve()
    await settle()
    expect(threads.queued).toBe(0)
    expect(threads.running).toBe(MAX_RUNTIME_THREADS)
    expect(images.get(MAX_RUNTIME_THREADS)!.calls).toEqual(["admit"])
    expect(replies.failed).toEqual([])
  })

  test("an image whose stop began is leaving too", async () => {
    const { threads, images } = await fullPage()
    images.get(0)!.stopping.resolve()
    await settle()
    threads.launch(payload(MAX_RUNTIME_THREADS))
    expect(threads.queued).toBe(1)
  })

  test("queued launches start in order as images stop", async () => {
    const { threads, images } = await fullPage()
    threads.exiting(FIRST_KEY)
    threads.exiting(FIRST_KEY + 1)
    const later = [MAX_RUNTIME_THREADS, MAX_RUNTIME_THREADS + 1]
    for (const ticket of later) threads.launch(payload(ticket))
    images.get(0)!.stopped.resolve()
    await settle()
    expect(images.has(later[0]!)).toBe(true)
    expect(images.has(later[1]!)).toBe(false)
    images.get(1)!.stopped.resolve()
    await settle()
    expect(images.has(later[1]!)).toBe(true)
  })

  test("a stop that never settles holds a queued launch only for the stop wait", async () => {
    const { threads, replies } = await fullPage({ stopMs: SHORT_WAIT_MS })
    threads.exiting(FIRST_KEY)
    threads.launch(payload(MAX_RUNTIME_THREADS))
    await until(() => replies.failed.length > 0)
    expect(replies.failed).toEqual([MAX_RUNTIME_THREADS])
    expect(replies.reported).toEqual([])
    expect(threads.queued).toBe(0)
  })

  test("an announced image whose stop never begins stops counting as leaving after the grace", async () => {
    const { threads, replies } = await fullPage({ exitGraceMs: SHORT_WAIT_MS })
    threads.exiting(FIRST_KEY)
    threads.launch(payload(MAX_RUNTIME_THREADS))
    expect(threads.queued).toBe(1)
    await until(() => replies.failed.length > 0)
    expect(replies.failed).toEqual([MAX_RUNTIME_THREADS])
    // The thread that kept running holds no later launch: it fails at once again.
    threads.exiting(FIRST_KEY)
    threads.launch(payload(MAX_RUNTIME_THREADS + 1))
    expect(replies.failed).toEqual([MAX_RUNTIME_THREADS, MAX_RUNTIME_THREADS + 1])
    expect(threads.queued).toBe(0)
  })

  test("an announced image whose stop began keeps counting past the grace", async () => {
    const { threads, images } = await fullPage({ exitGraceMs: SHORT_WAIT_MS })
    threads.exiting(FIRST_KEY)
    images.get(0)!.stopping.resolve()
    await new Promise((resolve) => setTimeout(resolve, SHORT_WAIT_MS * 3))
    threads.launch(payload(MAX_RUNTIME_THREADS))
    expect(threads.queued).toBe(1)
  })

  test("ledger refusals retried on unrelated stops still fail by the first deadline", async () => {
    const STUCK = 0
    const UNRELATED = 20
    const REFUSED = 99
    const STOP_EVERY_MS = SHORT_WAIT_MS
    const stopMs = SHORT_WAIT_MS * 2
    const images = new Map<number, ReturnType<typeof image>>()
    let refusedBuilds = 0
    const { threads, replies } = component(
      async (launch) => {
        if (launch.ticket === REFUSED) {
          refusedBuilds++
          throw budgetRefusal()
        }
        const entry = image(FIRST_KEY + launch.ticket)
        images.set(launch.ticket, entry)
        return entry.built
      },
      { stopMs },
    )
    for (let ticket = STUCK; ticket <= UNRELATED; ticket++) threads.launch(payload(ticket))
    await settle()
    // One image's stop began and never ends, so something is always leaving.
    images.get(STUCK)!.stopping.resolve()
    await settle()
    const queuedAt = performance.now()
    threads.launch(payload(REFUSED))
    await settle()
    expect(threads.queued).toBe(1)
    // Other images stop well past the deadline, and each stop retries the refused launch.
    let next = STUCK + 1
    const stops = setInterval(() => {
      if (next <= UNRELATED) images.get(next++)!.stopped.resolve()
    }, STOP_EVERY_MS)
    try {
      await until(() => replies.failed.includes(REFUSED))
    } finally {
      clearInterval(stops)
    }
    const waited = performance.now() - queuedAt
    expect(refusedBuilds).toBeGreaterThan(1)
    // Each retry kept the first deadline; a fresh wait per stop would outlast every stop.
    expect(waited).toBeLessThan(UNRELATED * STOP_EVERY_MS)
    expect(replies.reported).toEqual([])
  })

  test("when the last leaving image stops without making room, queued launches fail", async () => {
    const { threads, replies, images } = await fullPage()
    threads.exiting(FIRST_KEY)
    threads.launch(payload(MAX_RUNTIME_THREADS))
    threads.launch(payload(MAX_RUNTIME_THREADS + 1))
    images.get(0)!.stopped.resolve()
    await settle()
    expect(images.has(MAX_RUNTIME_THREADS)).toBe(true)
    expect(replies.failed).toEqual([MAX_RUNTIME_THREADS + 1])
  })

  test("a ledger refusal waits for a leaving image and retries when it stops", async () => {
    const leaving = image(FIRST_KEY)
    const retried = image(FIRST_KEY + 1)
    const builds = [
      async () => leaving.built,
      async (): Promise<BuiltThreadImage> => {
        throw budgetRefusal()
      },
      async () => retried.built,
    ]
    const { threads, replies } = component(() => builds.shift()!())
    threads.launch(payload(0))
    await settle()
    threads.exiting(FIRST_KEY)
    threads.launch(payload(1))
    await settle()
    expect(threads.queued).toBe(1)
    expect(threads.running).toBe(1)
    leaving.stopped.resolve()
    await settle()
    expect(retried.calls).toEqual(["admit"])
    expect(replies.failed).toEqual([])
    expect(replies.reported).toEqual([])
  })

  test("a ledger refusal with nothing leaving fails at once and reports nothing", async () => {
    const { threads, replies } = component(async () => {
      throw budgetRefusal()
    })
    threads.launch(payload(4))
    await settle()
    expect(replies.failed).toEqual([4])
    expect(replies.reported).toEqual([])
    expect(threads.running).toBe(0)
  })

  test("a launch whose process went away fails without a report", async () => {
    const { threads, replies } = component(async () => {
      throw new ProcessError(ProcessErrno.AGAIN, "the thread's process image is gone")
    })
    threads.launch(payload(6))
    await settle()
    expect(replies.failed).toEqual([6])
    expect(replies.reported).toEqual([])
  })

  test("a process's stop cancels only its own queued launches, without a report", async () => {
    const { threads, replies } = await fullPage()
    threads.exiting(FIRST_KEY)
    const ours = MAX_RUNTIME_THREADS
    const theirs = MAX_RUNTIME_THREADS + 1
    threads.launch(payload(ours))
    threads.launch({ ...payload(theirs), mainImage: OTHER_MAIN_IMAGE })
    threads.cancel(MAIN_IMAGE)
    expect(replies.failed).toEqual([ours])
    expect(threads.queued).toBe(1)
    expect(replies.reported).toEqual([])
  })

  test("disposal drops queued launches and launches nothing more", async () => {
    const { threads, replies, images } = await fullPage({ stopMs: SHORT_WAIT_MS })
    threads.exiting(FIRST_KEY)
    threads.launch(payload(MAX_RUNTIME_THREADS))
    threads.dispose()
    expect(threads.queued).toBe(0)
    threads.launch(payload(MAX_RUNTIME_THREADS + 1))
    await new Promise((resolve) => setTimeout(resolve, SHORT_WAIT_MS * 2))
    images.get(0)!.stopped.resolve()
    await settle()
    expect(replies.failed).toEqual([])
    expect(replies.reported).toEqual([])
    expect(images.has(MAX_RUNTIME_THREADS)).toBe(false)
  })
})

function budgetRefusal(): SharedMemoryAdmissionError {
  return new SharedMemoryAdmissionError({
    kind: SharedMemoryRefusalKind.BUDGET,
    requested: bytes(1),
    available: bytes(0),
    budget: bytes(1),
    awaitingRelease: bytes(0),
  })
}

async function until(ready: () => boolean): Promise<void> {
  const deadline = performance.now() + HANG_CAP_MS
  while (!ready()) {
    if (performance.now() > deadline) throw new Error("hang cap")
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
}
