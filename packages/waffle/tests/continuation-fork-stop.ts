import type { ContinuationHooks } from "../browser/process-broker/continuation/hooks.js"
import type { RewindInterruptWitness } from "../browser/worker/contracts.js"
import { PermitState } from "../core/control/park-lane.js"
import { ContinuationAbi as abi } from "../interrupt/continuation-abi.js"
import { readOutcome } from "../proc/outcome.js"
import { CommandLeaderExit, Signal } from "../proc/types.js"
import type { ContinuationCase } from "./continuation-fork-cases.js"
import { check } from "./continuation-fork-stop-observe.js"
import {
  ABORTED,
  expectDeath,
  expectFailure,
  type ForkRun,
  Guest,
  ORPHAN,
  stopCase,
  TWICE,
} from "./continuation-fork-stop-run.js"

const Exit = {
  BEFORE: "beforeObservation",
  AFTER: "beforePublish",
  CLOSING: "closeJobBeforePublish",
} as const
const Cut = { EARLY: "early", LATE: "late" } as const
type Cut = (typeof Cut)[keyof typeof Cut]
const RewindDelivery = { PID: "pid", COMMAND: "command" } as const
type RewindDelivery = (typeof RewindDelivery)[keyof typeof RewindDelivery]

function exitAt(exitParent: NonNullable<ContinuationHooks["exitParent"]>) {
  return async (run: ForkRun) => {
    const command = await run.launch(Guest.KILL, { exitParent })
    expectDeath(await command.result, Signal.SIGKILL, exitParent === Exit.AFTER ? ORPHAN : "")
  }
}

/** Stop while finish is outstanding. Wait for the owner's acceptance, not just the page post. */
async function stoppedReady(run: ForkRun, guest: typeof Guest.ABORT | typeof Guest.HOOKS) {
  const ready = run.gate("restore READY")
  const accepted = run.gate("owner acceptance")
  const command = await run.launch(guest, { ready: ready.hold, accepted: accepted.notice })
  const fork = await ready.wait(command)
  await fork.stop(fork.parent.pid)
  ready.release()
  check((await accepted.wait(command)) === fork, "Owner accepted a different attempt")
  fork.checkParentStopped()
  check(fork.attempt.permit() === PermitState.PENDING, "Stopped READY granted a permit")
  return { command, fork }
}

async function stopReady(run: ForkRun) {
  const { command, fork } = await stoppedReady(run, Guest.HOOKS)
  fork.attempt.expire()
  fork.attempt.forwardReady()
  // Cross the owner channel again before inspecting the still-hidden child.
  await run.broker.kill(fork.parent.pid, Signal.SIGSTOP)
  fork.checkParentStopped()
  await fork.hidden(run.runtime)
  await run.broker.kill(fork.parent.pid, Signal.SIGCONT)
  await run.success(command, Guest.HOOKS)
}

async function staleReady(run: ForkRun) {
  const first = run.gate("first restore")
  const second = run.gate("second restore")
  let next = first
  const command = await run.launch(Guest.STALE, { ready: (attempt) => next.hold(attempt) })
  const expired = await first.wait(command)
  next = second
  expired.attempt.expire()
  expired.attempt.forwardReady()
  first.release()
  const retry = await second.wait(command)
  check(
    expired.parent.pid === retry.parent.pid && expired.attempt.id !== retry.attempt.id,
    "Retry did not receive a fresh request",
  )
  expired.attempt.forwardReady()
  await run.broker.kill(retry.parent.pid, Signal.SIGCONT)
  await retry.hidden(run.runtime)
  retry.attempt.forwardReady()
  second.release()
  await run.success(command, Guest.STALE)
}

async function stoppedAbort(run: ForkRun) {
  const { command, fork } = await stoppedReady(run, Guest.ABORT)
  fork.attempt.fail(new Error("restore failed while stopped"))
  await fork.stoppedRollback()
  await run.broker.kill(fork.parent.pid, Signal.SIGCONT)
  await run.success(command, Guest.ABORT)
}

async function stoppedKill(run: ForkRun) {
  const { command, fork } = await stoppedReady(run, Guest.ABORT)
  await run.broker.kill(fork.parent.pid, Signal.SIGKILL)
  expectDeath(await command.result, Signal.SIGKILL)
}

async function hidden(run: ForkRun) {
  const ready = run.gate("hidden restore")
  const child = run.gate("child grant")
  const parent = run.gate("parent replay")
  const command = await run.launch(Guest.ACTIVATE, {
    ready: ready.hold,
    afterGrant: child.hold,
    rewinding: parent.hold,
  })
  const fork = await ready.wait(command)
  await fork.hidden(run.runtime)
  ready.release()
  await Promise.all([child.wait(command), parent.wait(command)])
  await fork.published(run.runtime)
  child.release()
  parent.release()
  await run.success(command, Guest.ACTIVATE)
}

async function parallel(run: ForkRun) {
  const first = run.gate("first parent")
  const second = run.gate("second parent")
  let next = first
  const one = await run.launch(Guest.HOOKS, { ready: (attempt) => next.hold(attempt) })
  const a = await first.wait(one)
  next = second
  const two = run.spawn(Guest.ACTIVATE)
  const b = await second.wait(two)
  check(
    a.parent.pid !== b.parent.pid &&
      a.attempt.pid !== b.attempt.pid &&
      a.attempt.sourceImage !== b.attempt.sourceImage &&
      a.attempt.contextKey !== b.attempt.contextKey,
    "Concurrent forks shared an image or reservation",
  )
  second.release()
  await run.success(two, Guest.ACTIVATE)
  await a.hidden(run.runtime)
  first.release()
  await run.success(one, Guest.HOOKS)
}

async function stopStage(run: ForkRun) {
  const stage = run.gate("stage")
  const capture = run.gate("capture")
  const command = await run.launch(Guest.HOOKS, { prepare: stage.hold, capture: capture.hold })
  const fork = await stage.wait(command)
  const pid = fork.parent.pid
  await fork.stop(pid)
  stage.release()
  await run.broker.kill(pid, Signal.SIGCONT)
  check((await capture.wait(command)) === fork, "Continue replayed reservation")
  await fork.stop(pid, capture.release)
  await run.broker.kill(pid, Signal.SIGCONT)
  await run.success(command, Guest.HOOKS)
}

/** Both processes are live, but neither has yet returned to libc. */
async function gatedPair(
  run: ForkRun,
  guest: typeof Guest.ACTIVATE | typeof Guest.GROUP | typeof Guest.KILL,
  mode?: string,
  onLeaderExit?: CommandLeaderExit,
) {
  const parent = run.gate("parent rewind")
  const child = run.gate("child activation")
  const command = await run.launch(
    guest,
    {
      rewinding: parent.hold,
      afterGrant: child.hold,
    },
    mode,
    onLeaderExit,
  )
  const [fork, granted] = await Promise.all([parent.wait(command), child.wait(command)])
  check(fork === granted, "Different forks reached grant and replay")
  await fork.published(run.runtime)
  return { command, fork, parent, child }
}

async function stopParent(run: ForkRun) {
  const { command, fork, parent, child } = await gatedPair(run, Guest.ACTIVATE)
  await fork.stop(fork.parent.pid, parent.release)
  child.release()
  await fork.childExited()
  await run.broker.kill(fork.parent.pid, Signal.SIGCONT)
  await run.success(command, Guest.ACTIVATE)
}

async function stopChild(run: ForkRun) {
  const { command, fork, parent, child } = await gatedPair(run, Guest.ACTIVATE)
  await fork.stop(fork.attempt.pid, child.release)
  check(fork.attempt.permit() === PermitState.GRANTED, "Stop revoked the child grant")
  parent.release()
  await run.broker.kill(fork.attempt.pid, Signal.SIGCONT)
  await run.success(command, Guest.ACTIVATE)
}

async function killChild(run: ForkRun) {
  const { command, fork, parent, child } = await gatedPair(run, Guest.ACTIVATE, "SIGKILL")
  await run.broker.kill(fork.attempt.pid, Signal.SIGKILL)
  child.release()
  parent.release()
  await run.success(command, Guest.ACTIVATE)
}

async function killBefore(run: ForkRun) {
  const ready = run.gate("precommit READY")
  const command = await run.launch(Guest.KILL, { ready: ready.hold })
  const fork = await ready.wait(command)
  await run.broker.kill(fork.parent.pid, Signal.SIGKILL)
  ready.release()
  expectDeath(await command.result, Signal.SIGKILL)
}

function interruptParent(signal: number, policy: CommandLeaderExit = CommandLeaderExit.JOIN) {
  return async (run: ForkRun) => {
    const { command, fork, parent, child } = await gatedPair(run, Guest.KILL, undefined, policy)
    await run.broker.kill(fork.parent.pid, signal)
    parent.release()
    // For STOP, keep the child held until the actual command waiter drains the job.
    if (policy === CommandLeaderExit.JOIN) child.release()
    expectDeath(await command.result, signal, policy === CommandLeaderExit.JOIN ? ORPHAN : "")
  }
}

function assertLiveRewindWitness(witness: RewindInterruptWitness | undefined): void {
  check(witness !== undefined, "Missing live rewind interrupt witness")
  check(
    witness.checkpoints >= 2,
    `Expected at least 2 live rewind checkpoints, saw ${witness.checkpoints}`,
  )
  check(
    witness.fatalResult === Signal.SIGINT && witness.fatalMode === abi.modes.REWIND,
    `Expected SIGINT fatal checkpoint in REWIND mode, saw ${JSON.stringify(witness)}`,
  )
  check(
    witness.trapped && witness.modeAtExit === abi.modes.REWIND && !witness.resumed,
    `Expected Wasm trap inside REWIND before fork_resume, saw ${JSON.stringify(witness)}`,
  )
}

function liveRewindInterrupt(delivery: RewindDelivery) {
  return async (run: ForkRun) => {
    const checkpoint = run.gate("live rewind checkpoint")
    const child = delivery === RewindDelivery.COMMAND ? run.gate("child activation") : undefined
    let witness: RewindInterruptWitness | undefined
    let witnessAttempt: Parameters<NonNullable<ContinuationHooks["rewindWitness"]>>[0] | undefined
    const command = await run.launch(Guest.REWIND_SIGINT, {
      rewindCheckpoint: checkpoint.hold,
      rewindWitness: (attempt, observed) => {
        witnessAttempt = attempt
        witness = observed
      },
      ...(child ? { afterGrant: child.hold } : {}),
    })
    const fork = child
      ? (await Promise.all([checkpoint.wait(command), child.wait(command)]))[0]
      : await checkpoint.wait(command)
    check(!readOutcome(fork.parent.signals.outcome), "Parent exited before async SIGINT")
    if (delivery === RewindDelivery.COMMAND) await command.signal(Signal.SIGINT)
    else await run.broker.kill(fork.parent.pid, Signal.SIGINT)
    checkpoint.release()
    child?.release()
    const expectedOutput = delivery === RewindDelivery.COMMAND ? "" : ORPHAN
    expectDeath(await command.result, Signal.SIGINT, expectedOutput)
    check(witnessAttempt === fork.attempt, "Live rewind witness belonged to another attempt")
    assertLiveRewindWitness(witness)
    await run.refunded()
  }
}

async function failedRewind(run: ForkRun) {
  const command = await run.launch(Guest.KILL, { failParentRewind: true })
  expectFailure(await command.result, ORPHAN, "fork: rewind lost")
}

function groupCut(cut: Cut, signal: number) {
  return async (run: ForkRun) => {
    const stage = run.gate("group signal during staging")
    const parent = run.gate("group signal before parent replay")
    const child = run.gate("group signal before child release")
    const hooks =
      cut === Cut.EARLY
        ? { prepare: stage.hold }
        : { rewinding: parent.hold, afterGrant: child.hold }
    const command = await run.launch(Guest.GROUP, hooks, cut)
    const fork = await (cut === Cut.EARLY ? stage : parent).wait(command)
    if (cut === Cut.LATE) {
      await child.wait(command)
      await fork.published(run.runtime)
    }
    await fork.signalGroup(signal)
    stage.release()
    parent.release()
    child.release()
    if (signal === Signal.SIGUSR1) return run.success(command, Guest.GROUP)
    expectDeath(await command.result, signal)
  }
}

async function gapDeath(run: ForkRun) {
  const gap = run.gate("transferred snapshot")
  const transfer = run.gate("snapshot receipt")
  let constructed = false
  const command = await run.launch(Guest.KILL, {
    snapshot: transfer.notice,
    beforeFinish: gap.hold,
    construct: () => {
      constructed = true
    },
  })
  const fork = await gap.wait(command)
  check((await transfer.wait(command)) === fork, "Wrong parent snapshot")
  await fork.attempt.terminateParent()
  expectFailure(await command.result, "")
  check(!constructed, "Restore started without a finish request")
}

async function disposeDuringStage(run: ForkRun) {
  const stage = run.gate("stage during disposal")
  const command = await run.launch(Guest.HOOKS, { prepare: stage.hold })
  await stage.wait(command)
  await disposeRunning(run, command.result)
}

async function disposeStopped(run: ForkRun) {
  const { command } = await stoppedReady(run, Guest.HOOKS)
  await disposeRunning(run, command.result)
}

async function disposeRunning(run: ForkRun, result: Promise<unknown>) {
  const rejected = result.catch((error: unknown) => error)
  await run.runtime.dispose()
  const error = await rejected
  check(
    error instanceof Error && error.message.includes("disposed while running a command"),
    `Wrong command result during disposal: ${String(error)}`,
  )
}

async function restart(run: ForkRun) {
  const command = await run.launch(Guest.RESTART, { reserveSignal: Signal.SIGUSR1 }, "deliverable")
  await run.success(command, Guest.RESTART)
}

async function escape(run: ForkRun) {
  const stage = run.gate("first staged fork")
  const command = await run.launch(Guest.ESCAPE, { prepare: stage.hold })
  const fork = await stage.wait(command)
  await run.broker.kill(fork.parent.pid, Signal.SIGUSR1)
  stage.release()
  await run.success(command, Guest.ESCAPE)
}

export const stopCases: readonly ContinuationCase[] = [
  stopCase("exit-before", exitAt(Exit.BEFORE), ABORTED),
  stopCase("exit-after", exitAt(Exit.AFTER)),
  stopCase("exit-after closing job", exitAt(Exit.CLOSING)),
  stopCase("stop-ready", stopReady),
  stopCase(Guest.STALE, staleReady, { committed: 1, aborted: 1 }),
  stopCase(Guest.ABORT, stoppedAbort, ABORTED),
  stopCase("stopped-abort kill", stoppedKill, ABORTED),
  stopCase("hidden", hidden),
  stopCase("parallel", parallel, TWICE),
  stopCase("stop-stage", stopStage),
  stopCase("stop-after parent", stopParent),
  stopCase("stop-after child", stopChild),
  stopCase("kill-boundary before", killBefore, ABORTED),
  stopCase("kill-boundary after", interruptParent(Signal.SIGKILL)),
  stopCase(
    "kill-boundary stop on leader exit",
    interruptParent(Signal.SIGKILL, CommandLeaderExit.STOP),
  ),
  stopCase("kill-boundary failed replay", failedRewind),
  stopCase("kill-boundary child", killChild),
  stopCase("group-cut early", groupCut(Cut.EARLY, Signal.SIGUSR1)),
  stopCase("group-cut late", groupCut(Cut.LATE, Signal.SIGUSR1)),
  stopCase("group-cut fatal early", groupCut(Cut.EARLY, Signal.SIGTERM), ABORTED),
  stopCase("group-cut fatal late", groupCut(Cut.LATE, Signal.SIGTERM)),
  stopCase("rewind-interrupt", interruptParent(Signal.SIGINT)),
  stopCase("rewind-interrupt live", liveRewindInterrupt(RewindDelivery.PID)),
  stopCase("rewind-interrupt command signal", liveRewindInterrupt(RewindDelivery.COMMAND)),
  stopCase("parent-gap-death", gapDeath, ABORTED),
  stopCase("dispose-mid-fork stage", disposeDuringStage, ABORTED),
  stopCase("dispose-mid-fork stopped", disposeStopped, ABORTED),
  stopCase("restart deliverable", restart),
  stopCase(Guest.ESCAPE, escape, TWICE),
]
