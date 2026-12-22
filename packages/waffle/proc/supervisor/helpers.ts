import { allocateSharedControl } from "../../memory/control.ts"
import { DescriptorTable } from "../../core/descriptors.js"
import { controlLoad, TaggedCells, type ControlCells } from "../control.js"
import {
  directoryJobIdentity,
  directoryReaperPid,
  directoryState,
  type DirectoryHandle,
} from "../directory.js"
import { isInt32Array, isSharedArrayBuffer } from "../intrinsics/host.js"
import { captureNativeReturn, createPresetDirectoryObservation } from "../observation.js"
import { claimOutcome, outcomeWord, readOutcome } from "../outcome.js"
import type { ProcessRetirementOptions } from "./retirement.js"
import type { ExecutableRegistry, ResolvedExecutable } from "../registry.js"
import {
  checkedSignalNumber,
  createSignalState,
  defaultSignalTerminates,
  isCatchableSignal,
  requestSignal,
  stopsByDefault,
  SignalAction,
} from "../signals.js"
import {
  createProcessImage,
  type ProcessRecord,
  type ProcessTable,
  type ExecCaller,
  type ReplacementAdmission,
} from "../table.js"
import {
  type CommandPrograms,
  FIRST_IMAGE_GENERATION,
  ProcessExitKind,
  ProcessErrno,
  ProcessError,
  Signal,
  checkedProcessCwd,
  checkedProcessKind,
  checkedSearchPath,
  snapshotLogicalProcessIdentity,
  snapshotSpawnWorker,
  type CommandProcessContext,
  JobLifetime,
  type LogicalProcessIdentity,
  type ProcessContext,
  type ProcessExit,
  type ProcessHandle,
  type SharedJobIdentity,
  type SpawnRequest,
  type AdmittedSpawnReservation,
  type SpawnReservation,
} from "../types.js"
import { NodeKinds } from "../../core/node-kinds.js"
import type { PreloadedProgram } from "./kept-images.js"

/** What an exec holds for its new program before it gives up the old one. */
export interface ReplacementReservation {
  /** Only for a program whose Worker makes its own memory. */
  readonly preloaded?: PreloadedProgram
  /** Returns what no launch claimed, except `preloaded`, which has its own end. */
  release(): Promise<void> | void
}

export interface SupervisorOptions extends ProcessRetirementOptions {
  commandGraphics(
    rootPid: number,
    selector: number,
  ): { readonly id: number; active(): boolean } | undefined
  registry: ExecutableRegistry
  launch(context: ProcessContext): ProcessHandle | Promise<ProcessHandle>
  launchCommand(context: CommandProcessContext): ProcessHandle | Promise<ProcessHandle>
  table: ProcessTable
  /** The image owner joins its exact accepted adapter handle and native resources before release. */
  stopImage(pid: number, generation: number, signal: AbortSignal): Promise<void>
  /**
   * Ticket a known image plan before the exec snapshot and start the Worker that gets its memory,
   * or take over `kept`, which an earlier attempt of the same exec started.
   */
  reserveReplacement(
    pid: number,
    executable: string,
    resolved: ResolvedExecutable,
    kept: PreloadedProgram | undefined,
  ): ReplacementReservation | undefined
  /** What makes a refused reservation worth another attempt: loaded code, or idle Workers' memory. */
  replacementRoom?(error: unknown): Promise<void> | undefined
  /**
   * Final reversible source checks, followed by the owner seal and lane-only quiescence. The seal
   * leaves `threadCpuMicros`, the caller's time, to the new program.
   */
  commitReplacement(
    pid: number,
    generation: number,
    resolved: ResolvedExecutable,
    caller: ExecCaller | undefined,
    threadCpuMicros: number,
  ): ReplacementAdmission
  /**
   * The image `generation` of `pid` resolved and is about to launch: the argv it runs and the
   * file it leased, if any. A spawn and an exec successor each report once.
   */
  imageResolved(pid: number, generation: number, argv: readonly string[], exePath?: string): void
  /** Owner-serialized exec-commit for a fenced generation; resolves to fatal signal or 0. */
  commitExec(pid: number, generation: number, guest: boolean): Promise<number>
  /** Owner-serialized catchable signal delivery for a managed directory-backed process. */
  deliverSignal(pid: number, signal: number): void
  /** Owner-serialized job-wide signal delivery (including SIGKILL) for a directory-backed job. */
  deliverJobSignal(jobId: number, signal: number): void
  replacementFailed(pid: number, error: unknown): void
  staleImage(pid: number, generation: number): void
  /** Cleanup failures are diagnostics, never a reason to leave peers blocked or skip teardown. */
  onError(error: unknown): void
  /** Fails closed on new process admission once program rollback/uninstall leaves dirty state. */
  assertProgramsCoherent(): void
}

export interface RootProcessOptions extends SpawnReservation {
  /** Initial root cwd; omitted roots explicitly start at /. */
  cwd?: string
  descriptors?: DescriptorTable
  foreground?: boolean
}

function signalWord(source?: ControlCells | SharedArrayBuffer): ControlCells {
  const word =
    source instanceof TaggedCells || isInt32Array(source)
      ? source
      : new Int32Array(source ?? allocateSharedControl(Int32Array.BYTES_PER_ELEMENT))
  if (!isSharedArrayBuffer(word.buffer) || word.length !== 1)
    throw new TypeError("signal word must be one shared int32")
  return word
}

/** Only a spawn from the command root can introduce a session selector. Exec keeps the record. */
export function resolveSpawnCommandSessions(
  parent: ProcessRecord | undefined,
  parentPid: number,
  rootPid: number,
  spec: SpawnRequest,
  options: SupervisorOptions,
): Pick<ProcessRecord, "commandGraphics" | "commandAudio" | "commandMedia"> {
  const selected = parentPid === rootPid ? spec : undefined
  const graphicsId = selected?.hostGraphics ?? parent?.commandGraphics?.id
  return {
    commandGraphics:
      graphicsId === undefined ? undefined : options.commandGraphics(rootPid, graphicsId),
    commandAudio: selected?.hostAudio ?? parent?.commandAudio,
    commandMedia: selected?.hostMedia ?? parent?.commandMedia,
  }
}

export function resolveSpawnCommandPrograms(
  parent: ProcessRecord | undefined,
  parentPid: number,
  rootPid: number | undefined,
  request: SpawnRequest,
  rootPrograms: (rootPid: number | undefined) => CommandPrograms | undefined,
): CommandPrograms | undefined {
  const inherited = parent && parent.pid !== rootPid ? parent.commandPrograms : undefined
  return (
    inherited ??
    (!parent || parentPid === rootPid ? request.hostPrograms : undefined) ??
    rootPrograms(rootPid)
  )
}

export function checkAdmittedIdentity(
  parentPid: number,
  spec: SpawnRequest,
  reservation: AdmittedSpawnReservation,
): { readonly processIdentity: LogicalProcessIdentity; readonly parentPid: number } {
  const pair = snapshotLogicalProcessIdentity(reservation.processIdentity)
  const observation = reservation.observation
  if (observation.kind !== NodeKinds.DIRECTORY)
    throw new ProcessError(ProcessErrno.INVAL, "admitted spawn requires a published directory row")
  const state = directoryState(observation)
  const reaperPid = directoryReaperPid(observation.directory)
  const parentMatches =
    state.parentPid === parentPid || (reaperPid !== 0 && state.parentPid === reaperPid)
  const logicalParentMatches =
    pair.parentPid === state.processIdentity.parentPid ||
    (reaperPid !== 0 && state.processIdentity.parentPid === reaperPid)
  if (
    !parentMatches ||
    reservation.pid !== state.pid ||
    checkedProcessKind(spec.processKind) !== state.processKind ||
    pair.pid !== state.processIdentity.pid ||
    !logicalParentMatches
  )
    throw new ProcessError(
      ProcessErrno.INVAL,
      "admitted process identity conflicts with published row",
    )
  if (state.processKind === "process" && pair.pid !== state.pid)
    throw new ProcessError(ProcessErrno.INVAL, "process leader must own its execution identity")
  const processIdentity =
    state.processIdentity.parentPid === pair.parentPid
      ? pair
      : snapshotLogicalProcessIdentity({
          pid: pair.pid,
          parentPid: state.processIdentity.parentPid,
        })
  return { processIdentity, parentPid: state.parentPid }
}

export function snapshot(
  spec: SpawnRequest,
  selection: Pick<SpawnRequest, "job" | "jobLifetime">,
): Readonly<SpawnRequest> {
  const searchPath = checkedSearchPath(spec.searchPath, spec.executable)
  // Own all mutable request data before returning to the guest's synchronous spawn call.
  return {
    executable: spec.executable,
    processKind: checkedProcessKind(spec.processKind),
    argv: spec.argv.slice(),
    env: { ...spec.env },
    cwd: checkedProcessCwd(spec.cwd),
    job: selection.job,
    ...(selection.jobLifetime === undefined ? {} : { jobLifetime: selection.jobLifetime }),
    fds: spec.fds.map((binding) => ({ ...binding })),
    ...(spec.exactDescriptors ? { exactDescriptors: true } : {}),
    ...(spec.observeStart ? { observeStart: true } : {}),
    ...(spec.signalMask === undefined ? {} : { signalMask: spec.signalMask }),
    ...(spec.signalDefault === undefined ? {} : { signalDefault: spec.signalDefault }),
    ...(searchPath === undefined ? {} : { searchPath }),
    ...(spec.unresolvedCwd ? { unresolvedCwd: true } : {}),
    ...(spec.cwdContext === undefined ? {} : { cwdContext: { ...spec.cwdContext } }),
    ...(spec.hostPrograms === undefined ? {} : { hostPrograms: spec.hostPrograms }),
    ...snapshotSpawnWorker(spec.worker),
  }
}

/** Adopt an admitted spawn's shared control words, which its directory owner initialized. */
export function prepareReservedControls(reservation: SpawnReservation) {
  const { interrupt, requestedSignal, jobStop, jobStopAck } = allocateRecordSignals(reservation)
  const outcome = outcomeWord(reservation.outcome)
  const signalState = createSignalState(reservation.signalState)
  return { interrupt, requestedSignal, jobStop, jobStopAck, outcome, signalState }
}

export function isMissingRecordError(error: unknown): boolean {
  return (
    error instanceof ProcessError &&
    (error.errno === ProcessErrno.SRCH || error.errno === ProcessErrno.CHILD)
  )
}

export function adoptSharedJob(
  table: ProcessTable,
  parentPid: number,
  job: number,
  rootPid: number | undefined,
  controlParent: number | undefined,
  foreground: boolean,
  jobLifetime: JobLifetime,
  jobIdentity: SharedJobIdentity,
): { job: number; createdJob: boolean } {
  if (table.job(job)) {
    table.adoptJobIdentity(job, jobIdentity)
    return { job, createdJob: false }
  }
  table.createJob(
    jobIdentity.ownerPid ?? parentPid,
    jobIdentity.foreground ?? foreground,
    job,
    jobIdentity,
    jobLifetime,
    rootPid,
  )
  const created = table.job(job)
  if (created && controlParent !== undefined && jobIdentity.controlParent === undefined)
    created.controlParent = controlParent
  table.adoptJobIdentity(job, jobIdentity)
  return { job, createdJob: true }
}

/** Adopt an already-settled directory row (preset-outcome / no-lifetime fallback) with zero Worker.
 * Keeps `result` private (`null`) until ProcessOwner confirmation settles so an auto-reap
 * candidate is never exposed to host waits. */
export function admitPresetRecordInto(
  table: ProcessTable,
  handle: DirectoryHandle,
): { readonly record: ProcessRecord; readonly state: ReturnType<typeof directoryState> } {
  const state = directoryState(handle)
  const observation = createPresetDirectoryObservation(handle)
  const jobIdentity = directoryJobIdentity(state)
  const parent = table.get(state.parentPid)
  const controlParent = controlLoad(state.controlParent)
  const { job, createdJob } = adoptSharedJob(
    table,
    state.parentPid,
    state.job,
    state.rootPid,
    controlParent,
    state.jobForeground,
    state.jobLifetime,
    jobIdentity,
  )
  const record: ProcessRecord = {
    pid: state.pid,
    parentPid: state.parentPid,
    processKind: state.processKind,
    processIdentity: state.processIdentity,
    job,
    ...(parent?.cgroup === undefined ? {} : { cgroup: parent.cgroup }),
    image: createProcessImage(FIRST_IMAGE_GENERATION, "/", new DescriptorTable(), null),
    controlParent,
    rootPid: state.rootPid,
    interrupt: state.signals.interrupt,
    requestedSignal: state.signals.requestedSignal,
    signalState: state.signals.signalState,
    ...(state.signals.jobStop ? { jobStop: state.signals.jobStop } : {}),
    ...(state.signals.jobStopAck ? { jobStopAck: state.signals.jobStopAck } : {}),
    outcome: state.signals.outcome,
    observation,
    nativeReturn: captureNativeReturn(observation),
    state: "running",
    result: null,
    jobSafe: false,
    signal: 0,
    revoked: true,
    retirement: { kind: "complete" },
    revocations: new Set(),
    waiters: new Set(),
  }
  try {
    table.insert(record, true)
  } catch (error) {
    if (createdJob) table.removeEmptyJob(job)
    throw error
  }
  return { record, state }
}

/** Allocate the shared/local signal transport words for one supervisor process record. */
export function allocateRecordSignals(
  source: Pick<SpawnReservation, "interrupt" | "requestedSignal" | "jobStop" | "jobStopAck">,
) {
  return {
    interrupt: signalWord(source.interrupt),
    requestedSignal: signalWord(source.requestedSignal),
    jobStop: signalWord(source.jobStop),
    jobStopAck: signalWord(source.jobStopAck),
  }
}

/** Build the ProcessRecord inserted by `ProcessSupervisor.createRoot`. */
export function buildRootRecord(
  pid: number,
  jobId: number,
  cwd: string,
  options: RootProcessOptions,
  signals: ReturnType<typeof allocateRecordSignals> & {
    readonly signalState: ControlCells
    readonly outcome: ReturnType<typeof import("../outcome.js").outcomeWord>
  },
  observation: ProcessRecord["observation"],
): ProcessRecord {
  return {
    pid,
    parentPid: 0,
    processKind: "process",
    processIdentity: snapshotLogicalProcessIdentity({ pid, parentPid: 0 }),
    job: jobId,
    cgroup: undefined,
    image: createProcessImage(
      FIRST_IMAGE_GENERATION,
      cwd,
      options.descriptors ?? new DescriptorTable(),
      null,
    ),
    ...signals,
    observation,
    state: "running",
    result: null,
    jobSafe: false,
    signal: 0,
    revoked: false,
    revocations: new Set(),
    waiters: new Set(),
  }
}

/** Direct SIGKILL, or direct delivery for external non-directory roots without a process owner. */
export function recordSupervisorSignal(
  record: ProcessRecord,
  signal: number,
  localSignal: boolean,
): void {
  if (record.result || record.revoked) return
  if (record.processKind === "thread" && isCatchableSignal(signal)) return
  const delivery = requestSignal(record, signal, localSignal)
  if (delivery.action === SignalAction.DEFAULT || delivery.action === SignalAction.HANDLED)
    record.signal = controlLoad(record.requestedSignal, 0)
  if (
    delivery.outcome?.kind === ProcessExitKind.SIGNALED &&
    delivery.outcome.code === Signal.SIGKILL
  )
    record.signal = Signal.SIGKILL
}

/** Resolve and claim an explicit guest default-signal outcome, or null when non-terminating. */
export function claimSupervisorDefaultSignal(
  record: ProcessRecord,
  signal: number | undefined,
  localSignal: boolean,
): ProcessExit | null {
  const settled = readOutcome(record.outcome)
  if (settled) return settled
  const sig = checkedSignalNumber(
    signal ?? (record.signal || controlLoad(record.requestedSignal, 0)),
  )
  const killed = controlLoad(record.requestedSignal, 0) === Signal.SIGKILL
  if (!killed && stopsByDefault(sig)) {
    throw new ProcessError(ProcessErrno.NOTSUP, "stop signals require a process owner")
  }
  if (!killed && !defaultSignalTerminates(sig)) return null
  return claimOutcome(
    record.outcome,
    {
      kind: ProcessExitKind.SIGNALED,
      code: killed ? Signal.SIGKILL : sig,
    },
    undefined,
    undefined,
    localSignal,
  )
}

async function waitRecordRetirement(record: ProcessRecord): Promise<void> {
  if (!record.result) await new Promise<void>((resolve) => record.waiters.add(() => resolve()))
  await Promise.resolve()
  await record.stopping?.complete
}

/** Resolve a process's job, falling back to an uncollected job led by `pid` after auto-reap. */
export function resolveJobOf(table: ProcessTable, pid: number): number {
  const record = table.get(pid)
  if (record) return record.job
  for (const job of table.jobValues()) {
    if (job.leaderPid === pid && !table.jobClaimed(job.id)) return job.id
  }
  throw new ProcessError(ProcessErrno.SRCH, `unknown process ${pid}`)
}

/** Kill and retire every record and job in `table` on supervisor teardown. */
export function disposeSupervisorTable(
  table: ProcessTable,
  recordKill: (record: ProcessRecord) => void,
  finishSignaled: (pid: number) => void,
  report: (error: unknown) => void,
): void {
  const records = Array.from(table.values())
  const retained = Array.from(table.jobValues()).some(
    (job) => job.jobLifetime === JobLifetime.CALLER_FATAL,
  )
  const drained = retained ? records.map((record) => waitRecordRetirement(record)) : []
  for (const record of records) {
    if (!record.revoked) recordKill(record)
  }
  for (const record of records) {
    if (table.get(record.pid) !== record) continue
    finishSignaled(record.pid)
    if (!retained) {
      table.remove(record.pid)
      table.removeJob(record.job)
    }
  }
  if (!retained) {
    table.clearJobs()
    return
  }
  void Promise.all(drained).then(
    () => {
      for (const record of records) table.remove(record.pid)
      table.clearJobs()
    },
    (error) => report(error),
  )
}
