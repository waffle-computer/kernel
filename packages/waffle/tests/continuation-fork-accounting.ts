import { bytes, declareSharedMemoryPlatform } from "../memory/reservations.js"
import { ChargeState } from "../memory/shared-guest.js"
import type { Runtime } from "../runtime.js"
import {
  type ContinuationCase,
  type ContinuationHost,
  describeFailure,
} from "./continuation-fork-cases.js"
import { RetainedControl, UNEXPLAINED_DEBT } from "./continuation-fork-retention.js"
import { check } from "./continuation-fork-stop-observe.js"
import { ABORTED, type ForkRun, Guest, stopCase } from "./continuation-fork-stop-run.js"

const MIB = 1024 * 1024
/** Room for one guest maximum (256 MiB) plus every control, but not a second maximum. */
const ONE_MAXIMUM = 384 * MIB
/** Room for two guest maxima plus every control, but not a third. */
const TWO_MAXIMA = 768 * MIB
const NONE = { committed: 0, aborted: 0 } as const
/** A committed hooks fork: the parent shares its root directory description with the child. */
const COMMITTED = {
  committed: 1,
  aborted: 0,
  retainedControl: [RetainedControl.SHARED_DIRECTORY_OFD],
} as const
/** A refused hooks fork staged the description and its two untouched rollback pipes
 * (continuation-fork-hooks.h `refused_fork`), all from the parent's control grant. */
const REFUSED = {
  committed: 0,
  aborted: 1,
  retainedControl: [RetainedControl.SHARED_DIRECTORY_OFD + 2 * RetainedControl.PIPE],
} as const

function bounded(budgetBytes: number, privateMemory: boolean) {
  const counts = { fixedBuffer: true, sharedMemory: true, privateMemory }
  return {
    sharedMemory: declareSharedMemoryPlatform({
      kind: "bounded",
      budgetBytes: bytes(budgetBytes),
      counts,
    }),
  }
}

function guestMaxima(runtime: Runtime) {
  return runtime.sharedMemory
    .snapshot()
    .holders.filter(({ shape, declaredBytes }) => shape.kind === "guest" && declaredBytes > 0)
    .map(({ declaredBytes }) => declaredBytes)
}

/** The child's ticket records its full declared maximum once, whatever the policy charges. */
async function admitted(run: ForkRun) {
  const ready = run.gate("admitted restore")
  let parent: readonly number[] = []
  const command = await run.launch(Guest.HOOKS, {
    prepare: () => {
      parent = guestMaxima(run.runtime)
    },
    ready: ready.hold,
  })
  await ready.wait(command)
  const both = guestMaxima(run.runtime)
  check(parent.length === 1, `Expected only the parent's maximum, saw ${parent}`)
  check(
    both.length === 2 && both.every((bytes) => bytes === parent[0]),
    `Expected one more full maximum for the child, saw ${both}`,
  )
  check(run.copies.length === 1, "READY preceded the snapshot transfer")
  ready.release()
  await run.success(command, Guest.HOOKS)
}

/** A counted second maximum cannot fit. The page refuses the ticket after staging, so reserve
 * rolls back and returns ENOMEM with paired parent hooks. */
async function refused(run: ForkRun) {
  const command = await run.launch(Guest.HOOKS, {}, "ENOMEM")
  await run.success(command, Guest.HOOKS)
}

async function handler(run: ForkRun) {
  const command = await run.launch(Guest.UNSUPPORTED, {}, "handler")
  await run.success(command, Guest.UNSUPPORTED)
  check(!run.begun.length, "Fork from a handler reserved a child")
}

// Three guest maxima plus their control grants and runtime backing, with
// less than a fourth maximum available even before its controls.
const GUEST_MAXIMUM = 256 * MIB
const CAPACITY = 4 * GUEST_MAXIMUM

async function capacity(run: ForkRun) {
  const rollback = run.gate("exhausted guest budget")
  const command = await run.launch(Guest.CAPACITY, { rollback: rollback.hold })
  await rollback.wait(command)
  const full = run.runtime.sharedMemory.snapshot()
  const guests = full.holders.filter(
    ({ shape, declaredBytes }) => shape.kind === "guest" && declaredBytes > 0,
  )
  check(run.begun.length === 3, `Expected three fork attempts, saw ${run.begun.length}`)
  check(
    run.copies.length >= 2 && run.copies.length <= 3,
    `Expected two committed captures (plus at most one overlapped refused capture), saw ${run.copies.length}`,
  )
  check(
    guests.length === 3 &&
      guests.every(
        ({ state, declaredBytes }) => state === ChargeState.Live && declaredBytes === GUEST_MAXIMUM,
      ),
    `Expected three live guest maxima, saw ${JSON.stringify(guests)}`,
  )
  check(
    full.availableBytes !== null &&
      full.availableBytes < GUEST_MAXIMUM &&
      !full.contradictions.length,
    `Expected a budget refusal, saw ${full.availableBytes} available and ${full.contradictions.length} contradictions`,
  )
  rollback.release()
  await run.success(command, Guest.CAPACITY)
  await run.refunded()
  check(!guestMaxima(run.runtime).length, "Guest maxima survived exit proof")
}

const refusal = { runtime: bounded(ONE_MAXIMUM, true) }

/** Negative control: the refused fork's two pipes are an extra charge beyond a committed fork's
 * retention, and the teardown check must reject exactly that, with no other failure. */
function extraChargeRejected(): ContinuationCase {
  const committedRetention = { ...ABORTED, retainedControl: COMMITTED.retainedControl }
  const inner = stopCase("extra charge", refused, committedRetention, refusal)
  const run = async (host: ContinuationHost) => {
    const error = await inner.run(host).then(
      () => undefined,
      (failure: unknown) => failure,
    )
    const message = error instanceof Error && !(error instanceof AggregateError) && error.message
    const rejection = `${UNEXPLAINED_DEBT}: expected guest-control [${COMMITTED.retainedControl}], saw [${REFUSED.retainedControl}]`
    check(
      typeof message === "string" && message.startsWith(rejection),
      `Expected only "${rejection}", got ${error === undefined ? "a pass" : describeFailure(error)}`,
    )
  }
  return { name: "retained-control extra charge rejected", run, freshPage: inner.freshPage }
}

export const accountingCases: readonly ContinuationCase[] = [
  stopCase(
    Guest.CAPACITY,
    capacity,
    { committed: 2, aborted: 1 },
    {
      runtime: bounded(CAPACITY, true),
    },
  ),
  stopCase("unsupported handler", handler, NONE),
  stopCase("budget-policy counted", admitted, COMMITTED, {
    runtime: bounded(TWO_MAXIMA, true),
  }),
  stopCase("budget-policy excluded", admitted, COMMITTED, {
    runtime: bounded(ONE_MAXIMUM, false),
  }),
  stopCase("launch-faults allocation refusal", refused, REFUSED, refusal),
  extraChargeRejected(),
]
