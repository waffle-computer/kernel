import type { BrowserProcessBroker } from "../browser/process-broker.js"
import type { ContinuationAttempt } from "../browser/process-broker/continuation/hooks.js"
import { PermitState } from "../core/control/park-lane.js"
import { DescriptorTable } from "../core/descriptors.js"
import { waitIdDirectory } from "../proc/abi/waitid.js"
import { controlLoad } from "../proc/control.js"
import {
  directoryGroupMembers,
  directoryState,
  directoryWake,
  findDirectoryJob,
  peekDirectoryProcess,
} from "../proc/directory.js"
import {
  phaseToken,
  RowPhase,
  RunState,
  SigchldCode,
  STAMP_WITNESS,
} from "../proc/directory/admission.js"
import { slotTable, slotToken, slotWord } from "../proc/directory/state.js"
import { atomicsWaitAsyncFor } from "../proc/intrinsics/host.js"
import { hasWaitStopEvent, readOutcome } from "../proc/outcome.js"
import { attachPipePublicationRegistry } from "../proc/pipes.js"
import { SignalClaim } from "../proc/signals.js"
import {
  ProcessErrno,
  ProcessError,
  ProcessExitKind,
  Signal,
  WaitIdOptions,
  WaitIdType,
} from "../proc/types.js"
import { WorkerProcessClient, workerProcessPipeRegistry } from "../proc/worker-client.js"
import type { Runtime } from "../runtime.js"
import { CONTINUATION_DEADLINE_MS } from "./continuation-fork-cases.js"
import { readAdmission } from "./fixtures/s2a2-harness.js"

export function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

function requireTransport(broker: BrowserProcessBroker, pid: number) {
  const transport = broker.transportFor(pid)
  check(transport, `No admitted transport for process ${pid}`)
  return transport
}

/** Retain the original job and directory so collection can be checked after the root retires. */
export class ForkObservation {
  readonly directory: SharedArrayBuffer
  readonly parent: ReturnType<typeof directoryState>
  readonly pipes: ReturnType<typeof attachPipePublicationRegistry>

  constructor(
    readonly broker: BrowserProcessBroker,
    readonly attempt: ContinuationAttempt,
  ) {
    const transport = requireTransport(broker, attempt.parentPid)
    this.directory = transport.directory
    this.parent = directoryState(transport)
    this.pipes = attachPipePublicationRegistry(workerProcessPipeRegistry(transport))
  }

  private async until(condition: () => boolean, label: string) {
    const wake = directoryWake(this.directory)
    const deadline = performance.now() + CONTINUATION_DEADLINE_MS
    for (;;) {
      const seen = Atomics.load(wake, 0)
      if (condition()) return
      const remaining = deadline - performance.now()
      check(remaining > 0, `No ${label} for fork ${this.attempt.pid}`)
      await atomicsWaitAsyncFor(wake, 0, seen, remaining).value
    }
  }

  async stop(pid: number, release?: () => void) {
    const row = peekDirectoryProcess(this.directory, pid)
    check(row, `Missing stop target ${pid}`)
    await this.broker.kill(pid, Signal.SIGSTOP)
    release?.()
    await this.until(() => {
      check(!readOutcome(row.signals.outcome), `Process ${pid} exited during stop`)
      return controlLoad(row.runState) === RunState.STOPPED && hasWaitStopEvent(row.signals.outcome)
    }, `stop acknowledgement from ${pid}`)
  }

  checkParentStopped() {
    check(controlLoad(this.parent.runState) === RunState.STOPPED, "Parent resumed without SIGCONT")
    check(!readOutcome(this.parent.signals.outcome), "Stopped parent already exited")
  }

  async parentSignaled(signal: number) {
    await this.until(() => {
      const outcome = readOutcome(this.parent.signals.outcome)
      return outcome?.kind === ProcessExitKind.SIGNALED && outcome.code === signal
    }, `parent signal ${signal} outcome`)
  }

  private peekExit() {
    return waitIdDirectory(
      this.directory,
      this.parent.pid,
      WaitIdType.P_PID,
      this.attempt.pid,
      WaitIdOptions.WEXITED | WaitIdOptions.WNOHANG | WaitIdOptions.WNOWAIT,
      () => controlLoad(this.parent.membership),
      () => {
        throw new Error("WNOWAIT collected the guest's child")
      },
    )
  }

  async childExited() {
    await this.until(() => this.peekExit()?.pid === this.attempt.pid, "child exit while stopped")
    check(this.peekExit()?.code === SigchldCode.CLD_EXITED, "Child did not exit normally")
    this.checkParentStopped()
  }

  private inGroup() {
    const group = directoryGroupMembers(this.directory, controlLoad(this.parent.membership))
    return group.some(({ pid }) => pid === this.attempt.pid)
  }

  async hidden(runtime: Runtime) {
    const { pid } = this.attempt
    check(!peekDirectoryProcess(this.directory, pid), "Unpublished child has a directory entry")
    check(!this.inGroup(), "Unpublished child joined the group")
    check(this.attempt.permit() === PermitState.PENDING, "Child was released before publication")
    check(await runtime.filesystem.stat(`/proc/${this.parent.pid}`), "Parent missing from procfs")
    check(!(await runtime.filesystem.stat(`/proc/${pid}`)), "Unpublished child visible in procfs")
    try {
      this.peekExit()
      throw new Error("Unpublished child is waitable")
    } catch (error) {
      if (!(error instanceof ProcessError && error.errno === ProcessErrno.CHILD)) throw error
    }
    try {
      await this.broker.kill(pid, Signal.SIGKILL)
      throw new Error("Unpublished child can be signalled")
    } catch (error) {
      if (!(error instanceof ProcessError && error.errno === ProcessErrno.SRCH)) throw error
    }
  }

  async published(runtime: Runtime) {
    const { pid, contextKey } = this.attempt
    const row = peekDirectoryProcess(this.directory, pid)
    check(row?.parentPid === this.parent.pid && row.job === this.parent.job, "Wrong child ancestry")
    check(controlLoad(row.context) === contextKey, "Child did not receive the reserved context")
    check(this.inGroup() && this.peekExit()?.pid === 0, "Gated child missing from group or wait")
    check(this.attempt.permit() === PermitState.GRANTED, "Published child has no grant")
    check(await runtime.filesystem.stat(`/proc/${pid}`), "Published child missing from procfs")
  }

  async signalGroup(signal: number) {
    const root = requireTransport(this.broker, this.parent.rootPid)
    const pgid = controlLoad(this.parent.membership)
    check(pgid === this.parent.pid, "Guest did not enter its own process group")
    // The command root's page client shares its existing owner queue. Never write the
    // parent Worker's lane, which has an outstanding reserve or finish request.
    const descriptors = new DescriptorTable()
    try {
      const client = new WorkerProcessClient({
        transport: root,
        processOwner: this.broker.processOwner(root.pid),
        signalClaim: SignalClaim.MAIN,
        descriptors,
        codec: this.broker.commandPipeHost(root).codec(),
        postMessage: () => {
          throw new Error("Unexpected group signal message")
        },
      })
      const result = await client.killGroupAsync(root.pid, pgid, signal)
      check(result === 0, `Group signal ${signal} failed with ${result}`)
    } finally {
      descriptors.dispose()
    }
  }

  private reservedRow() {
    const table = slotTable(this.directory, false)
    const token = phaseToken(this.attempt.pid, RowPhase.RESERVED)
    for (let slot = 0; slot < table.used; slot++) {
      if (slotToken(table, slot) === token) return slot
    }
    return undefined
  }

  /** Capture the exact reservation while READY is held, before forwarding it. */
  observePin() {
    const slot = this.reservedRow()
    const { pid } = this.attempt
    const table = slotTable(this.directory, false)
    const { reserved } = readAdmission(this.directory)
    check(slot !== undefined && reserved === 1n, "expected one pending reservation")
    const witness = slotWord(table, slot, STAMP_WITNESS, pid)
    check(!witness, "stamp already converted")
    return () => {
      check(this.pinned() && this.reservedRow() === slot, "reserved child changed slots")
      check(readAdmission(this.directory).reserved === reserved, "reservation credit changed")
      check(slotWord(table, slot, STAMP_WITNESS, pid) === witness, "stamp changed")
    }
  }

  async jobCollected() {
    await this.until(() => !findDirectoryJob(this.directory, this.parent.job), "job collection")
  }

  private outstanding() {
    const { active, reserved } = readAdmission(this.directory)
    const slot = this.reservedRow()
    const enrolled = this.pipes.enrolledPids().includes(this.attempt.pid)
    if (active === 0n && reserved === 0n && slot === undefined && !enrolled) return
    return `Fork ${this.attempt.pid} retained resources: active=${active}, reserved=${reserved}, reserved slot=${slot}, pipe enrollment=${enrolled}`
  }

  async stoppedRollback() {
    await this.until(() => !this.outstanding(), "logical rollback")
    this.checkParentStopped()
    check(!peekDirectoryProcess(this.directory, this.attempt.pid), "Aborted child remained live")
  }

  /** Unproved cleanup keeps the reserved row, and with it the PID and credit, as debt. */
  pinned() {
    check(!peekDirectoryProcess(this.directory, this.attempt.pid), "Pinned child was published")
    return this.reservedRow() !== undefined
  }

  /** The staged child still holds a reservation or a pipe enrollment. */
  retaining() {
    return this.outstanding() !== undefined
  }

  collected() {
    check(!findDirectoryJob(this.directory, this.parent.job), "Command left its job uncollected")
    check(!peekDirectoryProcess(this.directory, this.attempt.pid), "Child remained published")
    const held = this.outstanding()
    if (held) throw new Error(held)
  }
}
