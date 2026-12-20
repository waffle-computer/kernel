import { Signal } from "../proc/types.js"
import type { RunningCommand } from "../runtime.js"
import type { ContinuationCase } from "./continuation-fork-cases.js"
import { check } from "./continuation-fork-stop-observe.js"
import { ABORTED, type ForkRun, Guest, stopCase } from "./continuation-fork-stop-run.js"

const Refusal = { EAGAIN: "EAGAIN" } as const
/** A failed child that reports through the shared stderr. */
const FAILED_CHILD = "126"
const WAKES = 3

function injected(label: string) {
  return new Error(`injected ${label}`)
}

function settledFlag(command: RunningCommand) {
  const state = { settled: false }
  void command.result.finally(() => {
    state.settled = true
  })
  return state
}

/** `fork()` returns the refusal with paired parent hooks, and the staged writer is gone. */
async function refused(run: ForkRun, command: RunningCommand) {
  await run.success(command, Guest.HOOKS)
}

/** A rollback that starts after the stage reply blocks while unrelated wakes arrive. */
async function abortEof(run: ForkRun) {
  const ready = run.gate("restore READY")
  const release = run.gate("blocked logical release")
  const command = await run.launch(
    Guest.HOOKS,
    { ready: ready.hold, rollback: release.hold },
    Refusal.EAGAIN,
  )
  const state = settledFlag(command)
  const fork = await ready.wait(command)
  fork.attempt.fail(injected("restore failure after the stage reply"))
  check((await release.wait(command)) === fork, "Another attempt rolled back")
  ready.release()
  for (let wake = 0; wake < WAKES; wake++) {
    fork.attempt.wakeParent()
    // Cross the owner channel so a wrongly released parent could finish.
    await run.broker.kill(fork.parent.pid, Signal.SIGCONT)
  }
  check(!state.settled, "Parent returned before the staged writer was released")
  check(fork.retaining(), "Blocked rollback already released the staged child")
  release.release()
  await refused(run, command)
}

/** Abort while the page still prepares the stage, after the kernel retained the writer. */
async function inflightEof(run: ForkRun) {
  const stage = run.gate("stage before reply")
  let constructed = false
  const command = await run.launch(
    Guest.HOOKS,
    {
      prepare: stage.hold,
      construct: () => {
        constructed = true
      },
    },
    Refusal.EAGAIN,
  )
  const fork = await stage.wait(command)
  check(fork.retaining(), "Stage reached the page without a retained child")
  fork.attempt.fail(injected("abort before the stage reply"))
  stage.release()
  await refused(run, command)
  check(!constructed, "Aborted stage constructed the child worker")
}

/** A failed launch step rolls back with EAGAIN, and the child's ticket returns after proof. */
function launchFault(point: "construct" | "post") {
  return async (run: ForkRun) => {
    const command = await run.launch(
      Guest.HOOKS,
      {
        [point]: () => {
          throw new RangeError(`${point} failure`)
        },
      },
      Refusal.EAGAIN,
    )
    await refused(run, command)
    check(run.reason(run.begun[0]!)?.includes(`${point} failure`), "lost first launch cause")
    await run.refunded()
  }
}

/** A Worker failure recorded after LIVE, before adoption. The child exits 126 without writing. */
async function lateFailure(run: ForkRun) {
  const adopted = run.gate("child adoption")
  const command = await run.launch(
    Guest.ACTIVATE,
    {
      afterGrant: adopted.hold,
      adopt: (attempt) => {
        attempt.fail(injected("Worker error before adoption"))
        adopted.release()
      },
    },
    FAILED_CHILD,
  )
  await run.success(command, Guest.ACTIVATE)
}

export const faultCases: readonly ContinuationCase[] = [
  stopCase("abort-eof", abortEof, ABORTED),
  stopCase("inflight-eof", inflightEof, ABORTED),
  stopCase("launch-faults construct", launchFault("construct"), ABORTED),
  stopCase("launch-faults post", launchFault("post"), ABORTED),
  stopCase("late-child-failure before adoption", lateFailure),
]
