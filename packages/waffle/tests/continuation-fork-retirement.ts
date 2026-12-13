import { expect } from "bun:test"
import { commandOwners } from "../browser/command-owner.js"
import { createBrokerWith, type BrokerPumpClock } from "../browser/process-broker.js"
import { PublicationProbe } from "../proc/owner/message-types.js"
import { Signal } from "../proc/types.js"
import type { Runtime, RuntimeOptions } from "../runtime.js"
import {
  withContinuation,
  type ContinuationCase,
  type ContinuationHost,
} from "./continuation-fork-cases.js"
import { siblingRoute } from "./continuation-fork-owner-isolation.js"
import { ABORTED, expectDeath, ForkRun, Guest } from "./continuation-fork-stop-run.js"

// Delay delivery of Bun's real trusted close to the broker. terminate() and the
// Worker, including the restore permit and all guest code, run unmodified.
class DelayedCloseWorker extends Worker {
  readonly closed = Promise.withResolvers<void>()
  readonly release = Promise.withResolvers<void>()
  readonly delivered = Promise.withResolvers<void>()

  override addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ) {
    if (type !== "close" || typeof listener !== "function")
      return super.addEventListener(type, listener, options)
    super.addEventListener(
      type,
      (event) => {
        if (!event.isTrusted) return
        this.closed.resolve()
        void this.release.promise.then(() => {
          listener.call(this, event)
          this.delivered.resolve()
        })
      },
      options,
    )
  }
}

const Branch = { SIBLING: "sibling", PARENT: "parent", CHILD: "child", HIDDEN: "hidden" } as const
type Branch = (typeof Branch)[keyof typeof Branch]

async function runClosingJob(test: ForkRun, branch: Branch, host: ContinuationHost) {
  if (branch === Branch.SIBLING) {
    await siblingRoute("held sibling receipt", host, false)(test)
    test.verify(ABORTED)
    return
  }
  if (branch === Branch.HIDDEN) {
    const command = await test.launch(Guest.ABORT, { ready: (attempt) => attempt.expire() })
    await test.success(command, Guest.ABORT)
    test.verify(ABORTED)
    return
  }
  const command = await test.launch(Guest.KILL, { exitParent: PublicationProbe.CLOSING })
  expectDeath(await command.result, Signal.SIGKILL)
  test.verify({ committed: 1, aborted: 0 })
}

async function checkDisposal(
  runtime: Runtime,
  held: DelayedCloseWorker,
  joining: Promise<() => void>,
  late: boolean,
  baseline: number,
) {
  await held.closed.promise
  const disposal = runtime.dispose()
  const expire = await Promise.race([joining, disposal.then(() => undefined)])
  expect(expire).toBeDefined()
  if (late) {
    expire!()
    await disposal
    expect(runtime.sharedMemory.snapshot().debtBytes).toBeGreaterThan(baseline)
  }
  held.release.resolve()
  await held.delivered.promise
  await disposal
}

async function delayedProof(host: ContinuationHost, branch: Branch, late = false) {
  const joining = Promise.withResolvers<() => void>()
  const retirementClock: BrokerPumpClock = {
    set(run, ms) {
      joining.resolve(run)
      return setTimeout(run, ms)
    },
    clear: clearTimeout,
  }
  let held: DelayedCloseWorker | undefined
  const others: DelayedCloseWorker[] = []
  const preview1 = () => {
    const first = !held && !others.length
    const image = new DelayedCloseWorker(host.workers.preview1, { type: "module" })
    if (first === (branch === Branch.PARENT || branch === Branch.SIBLING)) held = image
    else {
      others.push(image)
      image.release.resolve()
    }
    return image
  }
  const options: RuntimeOptions = {
    workers: { ...host.workers, preview1 },
    processHost: (options) => createBrokerWith(options, { retirementClock }),
  }
  await withContinuation(
    host,
    async (runtime) => {
      const { broker } = await commandOwners.get(runtime)!()
      const test = new ForkRun(runtime, broker)
      const baseline = runtime.sharedMemory.snapshot().debtBytes
      try {
        await runClosingJob(test, branch, host)
        if (!held || others.length !== (branch === Branch.SIBLING ? 2 : 1))
          throw new Error("Unexpected number of command or restore workers")
        // Only the selected proof may remain. Otherwise expiring the common deadline
        // could also put the other image into debt before its close arrived.
        await Promise.all(others.map((worker) => worker.delivered.promise))
        await checkDisposal(runtime, held, joining.promise, late, baseline)
        test.verifyTeardown()
      } finally {
        held?.release.resolve()
        test.release()
      }
    },
    options,
  )
}

export const retirementCases: readonly ContinuationCase[] = Object.values(Branch)
  .map((branch) => ({
    name: "disposal joins trusted close for " + branch,
    run: (host: ContinuationHost) => delayedProof(host, branch),
  }))
  .concat({
    name: "late trusted close clears continuation debt",
    run: (host: ContinuationHost) => delayedProof(host, Branch.CHILD, true),
  })
