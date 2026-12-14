import { PermitState } from "../core/control/park-lane.js"
import { ChargeState } from "../memory/shared-guest.js"
import { Signal } from "../proc/types.js"
import { check } from "./continuation-fork-stop-observe.js"
import {
  ABORTED,
  expectDeath,
  type ForkRun,
  Guest,
  stopCase,
} from "./continuation-fork-stop-run.js"
import { threadedHost } from "./continuation-threaded.js"

async function stopped(run: ForkRun) {
  const ready = run.gate("pthread restore")
  const accepted = run.gate("owner accepted")
  const command = await run.launch(Guest.THREADED_CALLER, {
    ready: ready.hold,
    accepted: accepted.notice,
  })
  const fork = await ready.wait(command)
  const backings = run.runtime.sharedMemory.snapshot().sharedGuests
  const parent = backings.find(
    ({ owner, phase }) => owner.pid === fork.parent.pid && phase === ChargeState.Live,
  )
  const child = backings.find(
    ({ owner, phase }) => owner.pid === fork.attempt.pid && phase === ChargeState.Live,
  )
  check(parent && child && parent.id !== child.id, "missing distinct live shared backings")
  check(
    parent.chargedBytes === child.chargedBytes && child.chargedBytes === 32 * 1024 * 1024,
    "wrong effective maximum",
  )
  check(
    child.aliases.transferred === 1 && parent.aliases.transferred === 2,
    "wrong thread membership",
  )
  await fork.stop(fork.parent.pid)
  ready.release()
  await accepted.wait(command)
  fork.checkParentStopped()
  check(fork.attempt.permit() === PermitState.PENDING, "child granted through job stop")
  await run.broker.kill(fork.parent.pid, Signal.SIGCONT)
  await run.success(command, Guest.THREADED_CALLER)
}

async function rollback(run: ForkRun) {
  const command = await run.launch(Guest.THREADED_ROLLBACK, {
    ready: (attempt) => attempt.fail(new Error("reject transferred child")),
  })
  await run.success(command, Guest.THREADED_ROLLBACK)
}

async function unstarted(run: ForkRun) {
  let backing: symbol | undefined
  const command = await run.launch(Guest.THREADED_ROLLBACK, {
    construct({ pid }) {
      backing = run.runtime.sharedMemory
        .snapshot()
        .sharedGuests.find(
          ({ owner, phase }) => owner.pid === pid && phase === ChargeState.Live,
        )?.id
      throw new Error("refuse before Worker acquisition")
    },
  })
  await run.success(command, Guest.THREADED_ROLLBACK)
  check(backing, "missing unstarted child backing")
  const child = run.runtime.sharedMemory.snapshot().sharedGuests.find(({ id }) => id === backing)
  check(!child || child.phase === ChargeState.AwaitingCollection, "unstarted backing not retired")
}

async function killed(run: ForkRun) {
  const ready = run.gate("hidden pthread child")
  const command = await run.launch(Guest.THREADED_CALLER, { ready: ready.hold })
  const fork = await ready.wait(command)
  await run.broker.kill(fork.parent.pid, Signal.SIGKILL)
  await fork.parentSignaled(Signal.SIGKILL)
  ready.release()
  expectDeath(await command.result, Signal.SIGKILL)
}

const options = { host: threadedHost }
export const threadedRaces = [
  stopCase("threaded stop during restore", stopped, undefined, options),
  stopCase("threaded rollback before acquisition", unstarted, ABORTED, options),
  stopCase("threaded rollback after transfer", rollback, ABORTED, options),
  stopCase("threaded exit during restore", killed, ABORTED, options),
]
