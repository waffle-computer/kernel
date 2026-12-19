import { describe, expect, test } from "bun:test"
import { MAX_PROCESS_THREADS, MAX_RUNTIME_THREADS } from "../core/control/thread-limits.ts"
import {
  ProcessThreadImages,
  type BuiltThreadImage,
  type ThreadImageSteps,
  type ThreadImageWaits,
} from "../browser/process-broker/threads/images.ts"
import type { ThreadImageClock } from "../browser/process-broker/threads/clock.ts"
import type { ThreadLaunchPayload } from "../proc/owner/thread-spawns.ts"
import {
  SharedMemoryAdmissionError,
  SharedMemoryRefusalKind,
} from "../memory/shared-memory-refusal.ts"
import { bytes } from "../memory/platform.ts"
import { ProcessErrno, ProcessError } from "../proc/types.ts"
import { manualClock } from "./fixtures/manual-clock.ts"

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
function image(key: number, options: { readonly admitThrows?: Error } = {}) {
  const started = Promise.withResolvers<boolean>()
  const stopping = Promise.withResolvers<void>()
  const stopped = Promise.withResolvers<void>()
  const calls: string[] = []
  const built: BuiltThreadImage = {
    key,
    admit() {
      calls.push("admit")
      if (options.admitThrows) throw options.admitThrows
    },
    abort() {
      calls.push("abort")
    },
    started: started.promise,
    stopping: stopping.promise,
    stopped: stopped.promise,
    workerExited: stopped.promise,
  }
  return { built, calls, started, stopping, stopped }
}

/** Waits no test outlasts, unless it shortens one. */
const LONG_WAITS: ThreadImageWaits = { stopMs: HANG_CAP_MS, exitGraceMs: HANG_CAP_MS }

function component(
  build: ThreadImageSteps["build"],
  waits: Partial<ThreadImageWaits> = {},
  clock?: ThreadImageClock,
) {
  const replies = { ready: [] as number[], failed: [] as number[], reported: [] as unknown[] }
  const threads = new ProcessThreadImages(
    { build },
    {
      threadReady: (key) => replies.ready.push(key),
      threadFailed: (ticket) => replies.failed.push(ticket),
      report: (error) => replies.reported.push(error),
    },
    { ...LONG_WAITS, ...waits },
    clock,
  )
  return { threads, replies }
}

/**
 * A component running `MAX_RUNTIME_THREADS` images, each built image kept by its ticket. A ticket
 * in `refused` has its build answered by the test through `builds`.
 */
async function fullPage(
  waits: Partial<ThreadImageWaits> = {},
  clock?: ThreadImageClock,
  refused: readonly number[] = [],
) {
  const images = new Map<number, ReturnType<typeof image>>()
  const builds = new Map<number, PromiseWithResolvers<BuiltThreadImage>>()
  const parts = component(
    async (launch) => {
      if (refused.includes(launch.ticket)) {
        const build = Promise.withResolvers<BuiltThreadImage>()
        builds.set(launch.ticket, build)
        return build.promise
      }
      const entry = image(FIRST_KEY + launch.ticket)
      images.set(launch.ticket, entry)
      return entry.built
    },
    waits,
    clock,
  )
  for (let ticket = 0; ticket < MAX_RUNTIME_THREADS; ticket++) parts.threads.launch(payload(ticket))
  await settle()
  expect(parts.threads.running).toBe(MAX_RUNTIME_THREADS)
  return { ...parts, images, builds }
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
    const refused = image(FIRST_KEY, { admitThrows: new Error("admission failed") })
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
    const STOP_MS = 100
    const STOP_EVERY_MS = 30
    const { clock, advance } = manualClock()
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
      { stopMs: STOP_MS },
      clock,
    )
    for (let ticket = STUCK; ticket <= UNRELATED; ticket++) threads.launch(payload(ticket))
    await settle()
    // One image's stop began and never ends, so something is always leaving.
    images.get(STUCK)!.stopping.resolve()
    await settle()
    threads.launch(payload(REFUSED))
    await settle()
    expect(threads.queued).toBe(1)
    // Unrelated images stop one by one, and each stop retries the refused launch.
    let next = STUCK + 1
    while (!replies.failed.includes(REFUSED) && next <= UNRELATED) {
      advance(STOP_EVERY_MS)
      if (replies.failed.includes(REFUSED)) break
      images.get(next++)!.stopped.resolve()
      await settle()
    }
    // Stops at 30, 60 and 90 retried it; the first deadline, at 100, failed it before a fourth.
    expect(replies.failed).toEqual([REFUSED])
    expect(refusedBuilds).toBe(4)
    expect(next).toBe(STUCK + 4)
    expect(threads.queued).toBe(0)
    expect(replies.reported).toEqual([])
  })

  test("a retry refused past its deadline hands the freed room to the next queued launch", async () => {
    const STOP_MS = 100
    const A = MAX_RUNTIME_THREADS
    const B = A + 1
    const C = A + 2
    const { clock, advance } = manualClock()
    const { threads, replies, images, builds } = await fullPage({ stopMs: STOP_MS }, clock, [A])
    // Image 0's stop began and never ends.
    images.get(0)!.stopping.resolve()
    await settle()
    threads.launch(payload(A))
    advance(STOP_MS / 2)
    threads.launch(payload(B))
    expect(threads.queued).toBe(2)
    // Image 1 stops: A takes its room, and its build is still out when A's deadline passes.
    images.get(1)!.stopped.resolve()
    await settle()
    expect(threads.queued).toBe(1)
    advance(STOP_MS / 2)
    builds.get(A)!.reject(budgetRefusal())
    await settle()
    expect(replies.failed).toEqual([A])
    expect(images.get(B)!.calls).toEqual(["admit"])
    expect(threads.running).toBe(MAX_RUNTIME_THREADS)
    expect(threads.queued).toBe(0)
    // A later launch waits for the next stop, not behind a stranded B.
    threads.launch(payload(C))
    images.get(2)!.stopped.resolve()
    await settle()
    expect(images.get(C)!.calls).toEqual(["admit"])
    expect(replies.failed).toEqual([A])
    expect(replies.reported).toEqual([])
  })

  test("cancelling a ledger-refused head starts the launch queued behind it", async () => {
    const { threads, replies, images } = await ledgerBlockedQueue(manualClock())
    threads.cancel(OTHER_MAIN_IMAGE)
    await settle()
    expect(replies.failed).toEqual([LEDGER_REFUSED])
    expect(images.get(QUEUED_BEHIND)!.calls).toEqual(["admit"])
    expect(threads.queued).toBe(0)
    expect(replies.reported).toEqual([])
  })

  test("a ledger-refused head that times out starts the launch queued behind it", async () => {
    const time = manualClock()
    const { threads, replies, images } = await ledgerBlockedQueue(time)
    time.advance(LEDGER_STOP_MS / 2)
    expect(replies.failed).toEqual([LEDGER_REFUSED])
    await settle()
    expect(images.get(QUEUED_BEHIND)!.calls).toEqual(["admit"])
    expect(threads.queued).toBe(0)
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

  test("a ledger refusal after the image was built is final, even while an image is leaving", async () => {
    const leaving = image(FIRST_KEY)
    const refused = image(FIRST_KEY + 1, { admitThrows: budgetRefusal() })
    const builds = [leaving, refused]
    const { threads, replies } = component(async () => builds.shift()!.built)
    threads.launch(payload(0))
    await settle()
    threads.exiting(FIRST_KEY)
    threads.launch(payload(1))
    await settle()
    expect(refused.calls).toEqual(["admit", "abort"])
    expect(threads.queued).toBe(0)
    expect(replies.failed).toEqual([1])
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

const LEDGER_REFUSED = 1
const QUEUED_BEHIND = 2
const LEDGER_STOP_MS = 100

/**
 * One image leaving, under the runtime cap. `LEDGER_REFUSED` (another process's) found no room in
 * the ledger and waits at the head; `QUEUED_BEHIND`, launched half a wait later, would fit but
 * queues behind it in order.
 */
async function ledgerBlockedQueue({ clock, advance }: ReturnType<typeof manualClock>) {
  const images = new Map<number, ReturnType<typeof image>>()
  const parts = component(
    async (launch) => {
      if (launch.ticket === LEDGER_REFUSED) throw budgetRefusal()
      const entry = image(FIRST_KEY + launch.ticket)
      images.set(launch.ticket, entry)
      return entry.built
    },
    { stopMs: LEDGER_STOP_MS },
    clock,
  )
  const { threads } = parts
  threads.launch(payload(0))
  await settle()
  images.get(0)!.stopping.resolve()
  await settle()
  threads.launch({ ...payload(LEDGER_REFUSED), mainImage: OTHER_MAIN_IMAGE })
  await settle()
  expect(threads.queued).toBe(1)
  // Half the wait passes before the next launch, so the head expires first.
  advance(LEDGER_STOP_MS / 2)
  threads.launch(payload(QUEUED_BEHIND))
  expect(threads.queued).toBe(2)
  return { ...parts, images }
}

function budgetRefusal(): SharedMemoryAdmissionError {
  return new SharedMemoryAdmissionError({
    kind: SharedMemoryRefusalKind.BUDGET,
    requested: bytes(1),
    available: bytes(0),
    budget: bytes(1),
    awaitingRelease: bytes(0),
    uncollected: bytes(0),
  })
}

async function until(ready: () => boolean): Promise<void> {
  const deadline = performance.now() + HANG_CAP_MS
  while (!ready()) {
    if (performance.now() > deadline) throw new Error("hang cap")
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
}
