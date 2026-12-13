import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { commandOwners } from "../browser/command-owner.js"
import { registerSendOrThrowPost } from "../core/worker-post.js"
import { isOwnerFaulted } from "../proc/control.js"
import { OwnerRequestLane, type OwnerRequestArea } from "../proc/owner/lane.js"
import { OwnerControlType, OwnerPageType, RestoreStep } from "../proc/owner/message-types.js"
import type { OwnerControlMessage, OwnerPageMessage } from "../proc/owner/service.js"
import type { RestoreControlMessage } from "../proc/owner/service-messages.js"
import { Signal } from "../proc/types.js"
import { bounded } from "../testing/page-runner/driver.js"
import { loadContinuationHost } from "./continuation-fork-assets.js"
import {
  assertContinuationSuccess,
  CONTINUATION_DEADLINE_MS,
  describeFailure,
  throwFailures,
  withContinuation,
} from "./continuation-fork-cases.js"
import { check } from "./continuation-fork-stop-observe.js"
import { ABORTED, expectDeath, ForkRun, Guest } from "./continuation-fork-stop-run.js"
import { ownerWorker } from "./owner-page-helpers.js"
import { testCap } from "./subprocess-caps.js"

const directory = process.env.WAFFLE_CONTINUATION_FIXTURES
const Route = {
  PROVED: "proved release",
  NEGATIVE: "delivered cleanup failure",
  UNSENT: "known-unsent release",
  EMPTY: "empty cleanup failure",
  FLAG: "flag before failure detail",
  UNPRINTABLE: "unprintable cleanup failure",
} as const
type Route = (typeof Route)[keyof typeof Route]
const INITIATING = "restore refused at READY"
const CLEANUP = "page cleanup refused"
const UNSENT = "release refused before post"
const FORMAT = "cannot stringify cleanup"
const OWNER_FAULT = "ProcessOwnerFault"
const workers = {
  fs: new URL("../browser/fs-worker.ts", import.meta.url).href,
  notification: new URL("../browser/notification-worker.ts", import.meta.url).href,
  processOwner: new URL("../browser/process-owner-worker.ts", import.meta.url).href,
  preview1: new URL("../browser/preview1-worker.ts", import.meta.url).href,
}

// Observe the registered image's actual finish lane. The command root has a different lane.
class Wire {
  private readonly images = new Map<number, OwnerRequestArea>()
  private doorbell?: SharedArrayBuffer
  private worker?: Worker
  readonly closed = Promise.withResolvers<void>()
  readonly observed = Promise.withResolvers<void>()
  readonly rollbacks: RestoreControlMessage["attempt"][] = []
  readonly replies: RestoreControlMessage[] = []
  flagFirst = false
  forwarded = 0
  forcedStop = false

  constructor(readonly route: Route) {}

  start(): Worker {
    check(!this.worker, "unexpected second owner")
    const worker = ownerWorker(Worker, workers.processOwner)()
    this.worker = worker
    worker.addEventListener("close", (event) => {
      if (event.isTrusted) this.closed.resolve()
    })
    const native = worker.postMessage.bind(worker)
    let held: OwnerControlMessage | undefined
    worker.addEventListener("message", ({ data }: MessageEvent<OwnerPageMessage>) => {
      if (data.type !== OwnerPageType.RESTORE || data.event.kind !== RestoreStep.ROLLBACK) return
      this.rollbacks.push(data.event.attempt)
      if (held) {
        this.flagFirst = data.event.observedFailure
        native(held)
        held = undefined
      }
    })
    const send = (message: OwnerControlMessage, ...args: unknown[]) => {
      // Let the owner see the failure cell at READY before the detailed FAILED arrives.
      if (
        this.route === Route.FLAG &&
        message.type === OwnerControlType.RESTORE &&
        message.event.kind === RestoreStep.FAILED
      ) {
        held = message
        return
      }
      const release = this.beforePost(message)
      Reflect.apply(native, undefined, Array.of<unknown>(message).concat(args))
      if (release) this.forwarded++
    }
    if (this.route === Route.UNSENT) registerSendOrThrowPost(send)
    worker.postMessage = send
    return worker
  }

  private beforePost(message: OwnerControlMessage) {
    if (message.type === OwnerControlType.DOORBELL) this.doorbell = message.doorbell
    if (message.type === OwnerControlType.IMAGE && message.continuation)
      this.images.set(message.key, { lane: message.lane, body: message.body })
    if (message.type !== OwnerControlType.RESTORE || message.event.kind !== RestoreStep.RELEASED)
      return
    this.replies.push(message.event)
    this.observed.resolve()
    if (this.route === Route.UNSENT) throw new Error(UNSENT)
    return true
  }

  lane(key: number) {
    const area = this.images.get(key)
    check(area && this.doorbell, "missing registered source image")
    return new OwnerRequestLane(area, this.doorbell)
  }

  failCleanup() {
    if (this.route === Route.NEGATIVE || this.route === Route.FLAG) throw new Error(CLEANUP)
    if (this.route === Route.EMPTY) throw ""
    if (this.route !== Route.UNPRINTABLE) return
    const observed = this.observed
    throw {
      toString() {
        observed.resolve()
        throw new Error(FORMAT)
      },
    }
  }

  // A swallowed send failure strands the join. Record the verdict before forcing the
  // real Worker to close so the existing owner-loss path can drain the command.
  stop() {
    this.forcedStop = true
    this.worker?.terminate()
  }
}

async function exercise(run: ForkRun, wire: Wire) {
  const reports: string[] = []
  const causes: string[] = []
  const reported = Promise.withResolvers<void>()
  const ready = run.gate("restore READY")
  const command = await run.launch(
    Guest.HOOKS,
    {
      ready: ready.hold,
      rollback: () => wire.failCleanup(),
      diagnostic: (notice) => {
        reports.push(notice.cleanup)
        causes.push(notice.primary)
        reported.resolve()
        throw new Error("reporting sink refused")
      },
    },
    "EAGAIN",
  )
  const completion = command.result.then(
    (result) => ({ result, error: undefined }),
    (error: unknown) => ({ result: undefined, error }),
  )
  const fork = await ready.wait(command)
  const { attempt } = fork
  const lane = wire.lane(attempt.sourceImage)
  const finish = attempt.id + 1
  const { fault } = run.broker.processOwner(fork.parent.rootPid)!
  const pending = () => lane.nextId === finish + 1 && lane.result(finish) === undefined
  expect(pending()).toBe(true)
  attempt.fail(new Error(INITIATING))
  ready.release()
  await wire.observed.promise
  const faultAtSend = run.broker.processFault()
  const faultWord = isOwnerFaulted(fault)
  const sent = wire.forwarded
  const evidence = {
    route: wire.route,
    rollbacks: wire.rollbacks,
    releases: wire.replies,
    sent,
    finish,
    pending: pending(),
    faultWord,
    faultAtSend: faultAtSend && describeFailure(faultAtSend.error),
    settled: run.settledFor(attempt.pid),
  }
  console.log(JSON.stringify(evidence))
  if (!sent && !faultAtSend) wire.stop()
  const { result, error } = await completion
  const failure = run.broker.processFault()
  if (failure) await run.broker.processFaultSettled()
  console.log(
    JSON.stringify({
      route: wire.route,
      forcedStop: wire.forcedStop,
      command: result?.exit,
      error: error && describeFailure(error),
      fault: failure && describeFailure(failure.error),
      settled: run.settledFor(attempt.pid),
      pending: pending(),
    }),
  )
  expect(wire.rollbacks).toHaveLength(1)
  expect(wire.rollbacks[0]).toMatchObject({
    root: attempt.root,
    sourceImage: attempt.sourceImage,
    generation: attempt.generation,
    id: attempt.id,
    pid: attempt.pid,
    parentPid: attempt.parentPid,
    contextKey: attempt.contextKey,
  })
  check(wire.replies.length, "page cleanup failed before sending RELEASED")
  expect(wire.replies.map((entry) => entry.attempt)).toEqual(wire.rollbacks)
  const proved = wire.route === Route.UNSENT || wire.route === Route.PROVED
  expect(wire.replies[0]).toMatchObject({ ok: proved })
  expect(run.settledFor(attempt.pid)).toBe(1)
  if (proved) expect(reports).toEqual([])
  if (wire.route === Route.UNSENT) {
    expect(sent).toBe(0)
    check(faultAtSend, "known-unsent RELEASED left the owner waiting after the post threw")
    expect(faultAtSend.error).toMatchObject({ name: OWNER_FAULT })
    expect(faultWord).toBe(true)
    expect(describeFailure(faultAtSend.error)).toContain(UNSENT)
    expect(error).toMatchObject({ name: OWNER_FAULT })
    expect(pending()).toBe(true)
    return
  }
  expect(sent).toBe(1)
  if (error) throw error
  expect(failure).toBeUndefined()
  check(result, "no parent outcome")
  if (wire.route === Route.PROVED) {
    assertContinuationSuccess(Guest.HOOKS, result)
    return run.verify(ABORTED)
  }
  await bounded(reported.promise, CONTINUATION_DEADLINE_MS, "owner diagnostic")
  const release = wire.replies[0]!
  check(release.kind === RestoreStep.RELEASED && !release.ok, "expected failed release")
  expect(release.error.trim().length).toBeGreaterThan(0)
  expect(reports).toEqual([expect.stringContaining(release.error)])
  if (wire.route === Route.FLAG) expect(wire.flagFirst).toBe(true)
  expect(run.reason(attempt.pid)).toContain(INITIATING)
  expect(causes).toEqual([expect.stringContaining(INITIATING)])
  expectDeath(result, Signal.SIGKILL)
  expect(pending()).toBe(true)
  run.verify({ ...ABORTED, pinned: 1 })
}

async function checkRoute(route: Route) {
  const host = await loadContinuationHost(
    workers,
    async (file) => new Uint8Array(await Bun.file(join(directory!, file)).arrayBuffer()),
  )
  const wire = new Wire(route)
  const failures: unknown[] = []
  let run: ForkRun | undefined
  await withContinuation(
    host,
    async (runtime) => {
      const { broker } = await commandOwners.get(runtime)!()
      run = new ForkRun(runtime, broker)
      try {
        await bounded(exercise(run, wire), CONTINUATION_DEADLINE_MS, route)
      } finally {
        run.release()
      }
    },
    { workers: { ...workers, processOwner: () => wire.start() } },
  ).catch((error: unknown) => failures.push(error))
  try {
    await bounded(wire.closed.promise, CONTINUATION_DEADLINE_MS, "owner close")
    run?.verifyTeardown()
    console.log(JSON.stringify({ route, closed: true, teardown: true }))
  } catch (error) {
    failures.push(error)
  }
  throwFailures(failures)
}

describe.skipIf(!directory)("continuation release transport", () => {
  for (const route of Object.values(Route))
    test(route, () => checkRoute(route), testCap(3, CONTINUATION_DEADLINE_MS))
})
