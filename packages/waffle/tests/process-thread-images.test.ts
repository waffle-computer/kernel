import { describe, expect, test } from "bun:test"
import { MAX_PROCESS_THREADS, MAX_RUNTIME_THREADS } from "../core/control/thread-limits.ts"
import {
  ProcessThreadImages,
  type BuiltThreadImage,
  type ThreadImageSteps,
} from "../browser/process-broker/threads/images.ts"
import type { ThreadLaunchPayload } from "../proc/owner/thread-spawns.ts"

const FIRST_KEY = 100
/** Long enough that a test only passes when a stop, not the slot wait, ends a queued launch. */
const HANG_CAP_MS = 60_000
/** Short enough to run the expiry in a unit test. */
const SHORT_WAIT_MS = 20

function payload(ticket: number): ThreadLaunchPayload {
  return { ticket, rooted: true, mainImage: 1, creator: 1, pid: 7, tid: ticket + 1, startArg: 0 }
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

function component(build: ThreadImageSteps["build"], slotWaitMs = HANG_CAP_MS) {
  const replies = { ready: [] as number[], failed: [] as number[], reported: [] as unknown[] }
  const threads = new ProcessThreadImages(
    { build },
    {
      threadReady: (key) => replies.ready.push(key),
      threadFailed: (ticket) => replies.failed.push(ticket),
      report: (error) => replies.reported.push(error),
    },
    slotWaitMs,
  )
  return { threads, replies }
}

/** A component running `MAX_RUNTIME_THREADS` images, each built image kept by its ticket. */
async function fullPage(slotWaitMs: number) {
  const images = new Map<number, ReturnType<typeof image>>()
  const parts = component(async (launch) => {
    const entry = image(FIRST_KEY + launch.ticket)
    images.set(launch.ticket, entry)
    return entry.built
  }, slotWaitMs)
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

  test("a launch at the runtime cap waits for a stopping image, then takes its place", async () => {
    const { threads, replies, images } = await fullPage(SHORT_WAIT_MS)
    images.get(0)!.stopping.resolve()
    await settle()
    threads.launch(payload(MAX_RUNTIME_THREADS))
    expect(threads.queued).toBe(1)
    // Past the slot wait, a launch still waits while an image is stopping: every stop settles.
    await new Promise((resolve) => setTimeout(resolve, SHORT_WAIT_MS * 2))
    expect(replies.failed).toEqual([])
    images.get(0)!.stopped.resolve()
    await settle()
    expect(threads.queued).toBe(0)
    expect(threads.running).toBe(MAX_RUNTIME_THREADS)
    expect(images.get(MAX_RUNTIME_THREADS)!.calls).toEqual(["admit"])
    expect(replies.failed).toEqual([])
  })

  test("queued launches start in order as images stop", async () => {
    const { threads, images } = await fullPage(HANG_CAP_MS)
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

  test("with no image stopping, a launch past the runtime cap fails after the slot wait", async () => {
    const { threads, replies, images } = await fullPage(SHORT_WAIT_MS)
    threads.launch(payload(MAX_RUNTIME_THREADS))
    await new Promise((resolve) => setTimeout(resolve, SHORT_WAIT_MS * 2))
    expect(replies.failed).toEqual([MAX_RUNTIME_THREADS])
    expect(threads.queued).toBe(0)
    images.get(0)!.stopped.resolve()
    await settle()
    expect(threads.running).toBe(MAX_RUNTIME_THREADS - 1)
    expect(images.has(MAX_RUNTIME_THREADS)).toBe(false)
  })
})
