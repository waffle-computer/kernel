import { type TaggedCells, controlCas, controlLoad } from "../control.js"
import { OUTCOME_LIVE_FLAGS_MASK, decodeOutcome } from "../outcome.js"
import {
  JobLifetimeWord,
  JobRow,
  OUTCOME_TAG_MASK,
  ProcessRow,
  RowPhase,
  directoryRow as row,
  phaseToken,
  wakeDirectory,
} from "./admission.js"
import {
  type SlotTable,
  cells,
  type directoryJob,
  directoryState,
  identityOf,
  isCollectedProcess,
  slotTable,
  slotToken,
  slotWord,
} from "./state.js"
import {
  BigIntConstructor,
  NumberConstructor,
  arrayAppend,
  atomicsLoad,
} from "../intrinsics/core.js"
import { SignalAction, requestSignal } from "../signals.js"
import { ProcessErrno, ProcessError, type ProcessExit, ProcessExitKind, Signal } from "../types.js"

function jobHeaderLiveOrStaging(raw: BigInt64Array, job: number): boolean {
  const token = atomicsLoad(raw, 0)
  return token === phaseToken(job, RowPhase.RESERVED) || token === phaseToken(job, RowPhase.LIVE)
}

/**
 * Private tagged terminal-outcome reader matching both live (phase 1) and frozen-retiring
 * (phase 3) owner rows. Public lookups and OutcomeCell.valid() remain strictly phase-1 only.
 */
function readTaggedProcessOutcome(
  directory: SharedArrayBuffer,
  pid: number,
): { readonly found: true; readonly outcome: ProcessExit | null } | { readonly found: false } {
  const table = slotTable(directory, false)
  const live = phaseToken(pid, RowPhase.LIVE)
  const retiring = phaseToken(pid, RowPhase.RETIRING)
  for (let slot = 0; slot < table.used; slot++) {
    const token = slotToken(table, slot)
    if (token !== live && token !== retiring) continue
    const ownerRaw = row(directory, slot)
    const before = atomicsLoad(ownerRaw, 0)
    if (before !== live && before !== retiring) continue
    const encoded = atomicsLoad(ownerRaw, ProcessRow.OUTCOME)
    const after = atomicsLoad(ownerRaw, 0)
    if (after !== live && after !== retiring) continue
    if ((encoded & OUTCOME_TAG_MASK) !== 0n) {
      return { found: true, outcome: decodeOutcome(encoded) }
    }
    if ((encoded & ~OUTCOME_LIVE_FLAGS_MASK) !== BigIntConstructor(pid) << 3n) continue
    return { found: true, outcome: null }
  }
  return { found: false }
}

const MissingOwner = Object.freeze({
  IGNORE: "ignore",
  RETRY: "retry",
  CORRUPT: "corrupt",
} as const)
type MissingOwner = (typeof MissingOwner)[keyof typeof MissingOwner]

function missingOwnerDecision(
  raw: BigInt64Array,
  job: number,
  lifetimeCells: TaggedCells,
): MissingOwner {
  const token = atomicsLoad(raw, 0)
  // A still-staging (phase-2) row whose caller was already reaped is provisional:
  // the pending spawn's authoritative parent check will refuse with SRCH and unwind it.
  if (token !== phaseToken(job, RowPhase.LIVE)) return MissingOwner.IGNORE
  if (controlLoad(lifetimeCells) !== JobLifetimeWord.CALLER_FATAL) return MissingOwner.RETRY
  if (controlLoad(cells(raw, job, JobRow.OWNER)) === 0) return MissingOwner.IGNORE
  return MissingOwner.CORRUPT
}

function settleJobLifetime(
  directory: SharedArrayBuffer,
  slot: number,
  job: number,
  signaled?: number[],
  deferWake = false,
): boolean {
  try {
    const raw = row(directory, slot, true)
    if (!jobHeaderLiveOrStaging(raw, job)) return false
    const lifetimeCells = cells(raw, job, JobRow.LIFETIME)
    const lifetime = controlLoad(lifetimeCells)
    if (!jobHeaderLiveOrStaging(raw, job)) return false
    // Another sweep may have closed this job and not yet signalled its members: finish it.
    if (lifetime === JobLifetimeWord.CLOSING) return signalDirectoryJob(directory, job, signaled)
    if (lifetime !== JobLifetimeWord.CALLER_FATAL) return false
    const ownerPid = controlLoad(cells(raw, job, JobRow.OWNER))
    if (!jobHeaderLiveOrStaging(raw, job) || ownerPid === 0) return false
    const owner = readTaggedProcessOutcome(directory, ownerPid)
    if (!owner.found) {
      const decision = missingOwnerDecision(raw, job, lifetimeCells)
      if (decision === MissingOwner.IGNORE) return false
      if (decision === MissingOwner.RETRY)
        return settleJobLifetime(directory, slot, job, signaled, deferWake)
      throw new Error("owned job lost its owner identity")
    }
    if (!owner.outcome) return false
    const next =
      owner.outcome.kind === ProcessExitKind.SIGNALED
        ? JobLifetimeWord.CLOSING
        : JobLifetimeWord.SETTLED
    if (
      controlCas(lifetimeCells, 0, JobLifetimeWord.CALLER_FATAL, next) !==
      JobLifetimeWord.CALLER_FATAL
    )
      return false
    if (next === JobLifetimeWord.CLOSING) signalDirectoryJob(directory, job, signaled)
    if (!deferWake) wakeDirectory(directory)
    return true
  } catch (error) {
    if (isCollectedProcess(error)) return false
    throw error
  }
}

/** True when this delivery chose a member's outcome; a repeated SIGKILL changes nothing. */
function signalDirectoryJob(
  directory: SharedArrayBuffer,
  job: number,
  signaled?: number[],
): boolean {
  const table = slotTable(directory, false)
  let changed = false
  for (let slot = 0; slot < table.used; slot++) {
    const pid = identityOf(slotToken(table, slot))
    if (!pid || slotWord(table, slot, ProcessRow.JOB, pid) !== job) continue
    changed = signalDirectoryMember(directory, slot, pid, job, signaled) || changed
  }
  return changed
}

function signalDirectoryMember(
  directory: SharedArrayBuffer,
  slot: number,
  pid: number,
  job: number,
  signaled?: number[],
): boolean {
  try {
    const state = directoryState({ directory, slot, pid })
    if (state.job !== job) return false
    const chosen = requestSignal(state.signals, Signal.SIGKILL).action !== SignalAction.SETTLED
    if (chosen && signaled) arrayAppend(signaled, pid)
    return chosen
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
    return false
  }
}

/**
 * Shared reservations must observe owner death even before their spawn notice is admitted.
 * Every closing job's members get SIGKILL, including a job another sweep closed and paused
 * before signalling, and the sweep repeats until nothing changes, so a killed member's own
 * caller-fatal jobs close too.
 */
export function settleDirectoryJobLifetimes(
  directory: SharedArrayBuffer,
  signaled?: number[],
  deferWake = false,
): void {
  let changed: boolean
  do {
    changed = false
    const table = slotTable(directory, true)
    for (let slot = 0; slot < table.used; slot++) {
      const id = settlingLifetimeId(table, slot)
      if (id) changed = settleJobLifetime(directory, slot, id, signaled, deferWake) || changed
    }
  } while (changed)
}

/** Only an open caller-fatal job (1, phase 1 or 2) or a closing live job (3, phase 1) can change. */
function settlingLifetimeId(table: SlotTable, slot: number): number {
  const token = slotToken(table, slot)
  const id = NumberConstructor(token >> 32n)
  const phase = token & 0xffffffffn
  if (!id || (phase !== RowPhase.LIVE && phase !== RowPhase.RESERVED)) return 0
  const lifetime = slotWord(table, slot, JobRow.LIFETIME, id)
  if (lifetime === JobLifetimeWord.CALLER_FATAL) return id
  if (lifetime === JobLifetimeWord.CLOSING && phase === RowPhase.LIVE) return id
  return 0
}

export function checkDirectoryJobAdmission(
  directory: SharedArrayBuffer,
  group: ReturnType<typeof directoryJob>,
): void {
  settleDirectoryJobLifetimes(directory)
  refuseClosingDirectoryJob(group)
}

export function refuseClosingDirectoryJob(group: ReturnType<typeof directoryJob>): void {
  if (controlLoad(group.lifetime) === JobLifetimeWord.CLOSING)
    throw new ProcessError(ProcessErrno.CHILD, "owned job is closing")
}
