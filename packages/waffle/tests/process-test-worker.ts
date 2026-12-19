import { holdPipeWrite } from "./pipe-registry-browser.js"
import type { HeldPipeRequest } from "./fixtures/pipe-stop.js"
import { publishPages, type PublishRequest } from "./fixtures/memory-publish.js"
import { poisonProcessIntrinsics, type IntrinsicsReport } from "./fixtures/process-intrinsics.ts"
import { DescriptorTable } from "../core/descriptors.js"
import {
  controlAdd,
  controlCas,
  controlExchange,
  controlLoad,
  controlNotify,
  controlStore,
  controlWait,
} from "../proc/control.js"
import { claimOutcome, markStarted, readOutcome, startStatus } from "../proc/outcome.js"
import { PipeController, PipePublicationRegistry, attachPipeEndpoint } from "../proc/pipes.js"
import { WorkerPipeBroker } from "../proc/worker-pipes.js"
import { SignalClaim } from "../proc/signals.js"
import { ProcessError, type SpawnRequest } from "../proc/types.js"
import {
  WorkerProcessClient,
  workerProcessState,
  type ImageOwnerOptions,
  type WorkerDescriptorCodec,
  type WorkerProcessOwner,
  type WorkerProcessTransport,
} from "../proc/worker-client.js"

// The Worker of one test process (`/process-client.js`). Every spawn loads this module again, so it
// is apart from the cases, whose bundle is ten times as large.

export type Command =
  | { operation: "spawn"; job?: number }
  | { operation: "wait"; pid: number }
  | { operation: "wait-job" | "job-empty"; job: number }
  | { operation: "kill"; pid: number; signal: number }
  | { operation: "kill-job"; job: number; signal: number }
  | { operation: "snapshot" | "mutate-captured" | "read-captured" | "exercise-controls" }
  | {
      operation:
        | "poison-intrinsics"
        | "restore-intrinsics"
        | "load-bootstrap"
        | "bootstrap-check-active"
        | "pipe-intrinsics"
    }
  | { operation: "exit"; code: number }
type Request = { id: number } & (
  | { operation: "init"; transport: WorkerProcessTransport; processOwner?: WorkerProcessOwner }
  | Command
)
export type Failure = { name: string; message: string; errno?: number; stack?: string }
export type Response = { id: number; result?: unknown; error?: Failure }
export type WorkerFatal = { type: "process-test-fatal"; error: Failure }
export const emptyCodec: WorkerDescriptorCodec = {
  export() {
    throw new Error("Process fixture unexpectedly exported a descriptor")
  },
  import() {
    throw new Error("Process fixture unexpectedly imported a descriptor")
  },
  discard() {
    throw new Error("Process fixture unexpectedly discarded a descriptor")
  },
}

export interface ProcessWorkerBootstrapHost {
  onmessage: ((event: MessageEvent) => unknown) | null
  postMessage(message: unknown): void
  addEventListener(type: string, listener: (event: Event) => void): void
}
/** Self-contained: runner emits this TypeScript function's stripped source into its Worker.
 * The two optional dependencies let deterministic tests hold import completion explicitly. */
export async function installClientWorker(
  host: ProcessWorkerBootstrapHost = globalThis,
  load: () => Promise<{ installProcessTestWorker(): void }> = async () => {
    const modulePath = "/process-test-worker.js"
    return await import(modulePath)
  },
): Promise<void> {
  // Dynamic import yields to the Worker event loop. Own incoming init messages before
  // that first await, or a fast parent can dispatch init before any listener exists.
  const queued: MessageEvent[] = []
  const buffer = (event: MessageEvent) => {
    queued.push(event)
  }
  host.onmessage = buffer
  const fatal = (phase: string, error: unknown) => {
    host.postMessage({
      type: "process-test-fatal",
      error: {
        name: error instanceof Error ? error.name : "Error",
        message: `Process Worker ${phase}: ${error instanceof Error ? error.message : String(error)}`,
        stack: error instanceof Error ? error.stack : undefined,
      },
    })
  }
  host.addEventListener("error", (event) => {
    const error = event as ErrorEvent
    fatal(
      "uncaught error",
      error.error ?? `${error.message} at ${error.filename}:${error.lineno}:${error.colno}`,
    )
    event.preventDefault()
  })
  host.addEventListener("unhandledrejection", (event) => {
    fatal("unhandled rejection", (event as PromiseRejectionEvent).reason)
    event.preventDefault()
  })
  try {
    const tests = await load()
    tests.installProcessTestWorker()
    const handler = host.onmessage
    if (!handler || handler === buffer)
      throw new Error("Process fixture did not install a message handler")
    for (const event of queued) handler.call(host, event)
    queued.length = 0
  } catch (error) {
    fatal("bootstrap failed", error)
  }
}

/**
 * For the one case that needs a program's whole bootstrap, which is three times this module. Load it
 * before replacing any intrinsics: it keeps the ones it finds, as a program's Worker does.
 */
async function loadBootstrap(): Promise<typeof import("./process-test-bootstrap.js")> {
  const modulePath = "/process-test-bootstrap.js"
  return await import(modulePath)
}

/** Runs in a real module Worker; no emulated postMessage or replacement Worker globals. */
/** @browserEntry Called outside the import graph by generated pages or compiler probes. */
export function installProcessTestWorker(): void {
  const descriptors = new DescriptorTable()
  const send = globalThis.postMessage.bind(globalThis)
  let client: WorkerProcessClient | undefined
  let captured: ReturnType<typeof workerProcessState> | undefined
  let poisoned: ReturnType<typeof poisonProcessIntrinsics> | undefined
  let programBootstrap: typeof import("./process-test-bootstrap.js") | undefined
  globalThis.onmessage = async (
    event: MessageEvent<Request | HeldPipeRequest | PublishRequest>,
  ) => {
    const request = event.data
    if (request.operation === "publish-memory") {
      send("ready")
      publishPages(request)
      return
    }
    if (request.operation === "hold") {
      await holdPipeWrite(request).catch((error: unknown) => send(String(error)))
      return
    }
    try {
      if (request.operation === "init" && client)
        throw new Error("Process fixture initialized twice")
      if (request.operation === "init") {
        const owner: ImageOwnerOptions = request.processOwner
          ? { processOwner: request.processOwner, signalClaim: SignalClaim.MAIN }
          : {}
        client = new WorkerProcessClient({
          transport: request.transport,
          descriptors,
          codec: emptyCodec,
          postMessage(message) {
            send(message)
          },
          ...owner,
        })
        client.installBindings()
        captured = workerProcessState(request.transport)
        const result = {
          pid: client.pid,
          job: client.job,
          isolated: crossOriginIsolated,
          shared: request.transport.directory instanceof SharedArrayBuffer,
        }
        globalThis.postMessage({ id: request.id, result } satisfies Response)
        return
      }
      if (!client) throw new Error("Process fixture not initialized")
      if (request.operation === "poison-intrinsics" && poisoned)
        throw new Error("Process fixture intrinsics already poisoned")
      let result: unknown
      switch (request.operation) {
        case "spawn":
          result = client.spawn(client.pid, spawnRequest(request.job ?? -1))
          break
        case "wait":
          result = client.wait(client.pid, request.pid)
          break
        case "wait-job":
          result = client.waitJob(client.pid, request.job)
          break
        case "job-empty":
          result = client.jobEmpty(client.pid, request.job)
          break
        case "kill":
          client.kill(request.pid, request.signal)
          break
        case "kill-job":
          client.killJob(request.job, request.signal)
          break
        case "snapshot":
          result = snapshot(captured!)
          break
        case "mutate-captured":
          result = mutateCaptured(client, captured!)
          break
        case "read-captured":
          result = readCaptured(captured!)
          break
        case "exercise-controls":
          result = exerciseControls(captured!)
          break
        case "poison-intrinsics":
          poisoned = poisonProcessIntrinsics([
            client.options.transport.directory,
            client.options.transport.identity,
          ])
          break
        case "restore-intrinsics":
          result = poisoned?.restore()
          poisoned = undefined
          break
        case "load-bootstrap":
          if (poisoned) throw new Error("The bootstrap must load before intrinsics are replaced")
          programBootstrap = await loadBootstrap()
          break
        case "bootstrap-check-active":
          if (!programBootstrap) throw new Error("The bootstrap is not loaded")
          result = await programBootstrap.bootstrapCheckActive(client, () =>
            claimOutcome(captured!.signals.outcome, { kind: "signaled", code: 9 }),
          )
          break
        case "pipe-intrinsics":
          result = exercisePrivatePipes()
          break
        case "exit":
          descriptors.dispose()
          client.exit({ kind: "exited", code: request.code })
          break
      }
      globalThis.postMessage({ id: request.id, result } satisfies Response)
    } catch (error) {
      globalThis.postMessage({
        id: request.id,
        error: {
          name: error instanceof Error ? error.name : "Error",
          message: error instanceof Error ? error.message : String(error),
          errno: error instanceof ProcessError ? error.errno : undefined,
          stack: error instanceof Error ? error.stack : undefined,
        },
      } satisfies Response)
    }
  }
}

function assertDistinctPipeAttachments(
  first: ReturnType<PipeController["retain"]> | undefined,
  second: ReturnType<PipeController["retain"]> | undefined,
): void {
  if (!first || !second) return
  const broker = new WorkerPipeBroker({ relay: "manual" })
  try {
    const a = broker.attach(first.handle()),
      b = broker.attach(second.handle())
    assert(a !== b && broker.size === 2, "broker attachment never aliases independent pipes")
  } finally {
    broker.dispose()
  }
}

/** A real Worker exercises private pipe/registry/descriptor state while guest hooks run. */
function exercisePrivatePipes(): IntrinsicsReport {
  const registry = new PipePublicationRegistry({
    processCapacity: 2,
    cellsPerProcess: 1,
    maxCells: 128,
  })
  registry.registerProcess(1)
  registry.registerProcess(2)
  const pipe = new PipeController({
    capacity: 8,
    maxReaders: 2,
    maxWriters: 2,
    registry,
    relay: "manual",
  })
  const reader = pipe.retain(1, "read"),
    writer = pipe.retain(2, "write")
  const readHandle = reader.handle(),
    writeHandle = writer.handle(),
    arena = registry.handle().buffer
  const before = arena.byteLength
  const table = new DescriptorTable()
  const payload = new Uint8Array([65, 66, 67]),
    output = new Uint8Array(3)
  const observer = poisonProcessIntrinsics([
    arena,
    readHandle.buffer,
    readHandle.lifetime,
    writeHandle.lifetime,
    readHandle.wake.buffer as SharedArrayBuffer,
  ])
  let report: IntrinsicsReport
  let first: PipeController | undefined, second: PipeController | undefined
  let firstReader: ReturnType<PipeController["retain"]> | undefined,
    secondReader: ReturnType<PipeController["retain"]> | undefined
  try {
    // Identity must come from the pre-guest native, not the constant replacement.
    first = new PipeController({ relay: "manual" })
    second = new PipeController({ relay: "manual" })
    firstReader = first.retain(1, "read")
    secondReader = second.retain(1, "read")
    assert(
      firstReader.handle().id !== secondReader.handle().id,
      "independent poisoned pipes retain distinct identity",
    )
    let foreignRejected = false
    try {
      first.duplicate(secondReader)
    } catch {
      foreignRejected = true
    }
    assert(foreignRejected, "pipe duplicate rejects a foreign endpoint")
    const attached = attachPipeEndpoint(writeHandle)
    const fd = table.open(attached, 0n, 0n),
      duplicate = table.dup(fd)
    equal(attached.tryWrite([payload]), 3, "captured pipe write")
    equal(reader.tryRead([output]), 3, "captured pipe read")
    // Force the growable canonical arena to expand under the replacements.
    for (let index = 0; index < 12; index++) registry.allocate(2)
    table.close(fd)
    table.close(duplicate)
    registry.revoke(2)
    equal(writer.tryWrite([payload]), -8, "revoked pipe cannot publish")
    reader.close()
    writer.close()
    registry.collectProcess(1)
    registry.collectProcess(2)
    equal(registry.processCount, 0, "pipe owner rows collected")
    pipe.dispose()
  } finally {
    report = observer.restore()
    table.dispose()
    reader.close()
    writer.close()
    pipe.dispose()
    // Broker is trusted page-owned code: run attachment after restoring the guest realm.
    try {
      assertDistinctPipeAttachments(firstReader, secondReader)
    } finally {
      firstReader?.close()
      secondReader?.close()
      first?.dispose()
      second?.dispose()
      registry.collectProcess(1)
      registry.collectProcess(2)
    }
  }
  equal(Array.from(output), [65, 66, 67], "pipe payload stays correct")
  assert(arena.byteLength > before, "pipe arena grows under guest replacements")
  return report
}

function snapshot(state: ReturnType<typeof workerProcessState>) {
  return {
    pid: state.pid,
    job: state.job,
    interrupt: controlLoad(state.signals.interrupt),
    requested: controlLoad(state.signals.requestedSignal),
    signals: Array.from({ length: state.signals.signalState.length }, (_, index) =>
      controlLoad(state.signals.signalState, index),
    ),
    confirmed: controlLoad(state.confirmed),
    jobConfirmed: controlLoad(state.jobConfirmed),
    jobPending: controlLoad(state.jobPending),
    parent: controlLoad(state.controlParent),
    jobParent: controlLoad(state.jobControlParent),
    outcome: readOutcome(state.signals.outcome),
    jobOutcome: readOutcome(state.jobOutcome),
  }
}
export type MutationResult = { operation: string; errno: number | null }
function capturedAttempts() {
  const results: MutationResult[] = []
  const attempt = (operation: string, action: () => unknown) => {
    try {
      action()
      results.push({ operation, errno: null })
    } catch (error) {
      if (!(error instanceof ProcessError)) throw error
      results.push({ operation, errno: error.errno })
    }
  }
  return { results, attempt }
}
function mutateCaptured(
  client: WorkerProcessClient,
  state: ReturnType<typeof workerProcessState>,
): MutationResult[] {
  const { results, attempt } = capturedAttempts()
  const controls = [
    ["interrupt", state.signals.interrupt, 0],
    ["requestedSignal", state.signals.requestedSignal, 0],
    ["signalDisposition", state.signals.signalState, 15],
    ["confirmed", state.confirmed, 0],
    ["jobConfirmed", state.jobConfirmed, 0],
    ["jobPending", state.jobPending, 0],
    ["controlParent", state.controlParent, 0],
    ["jobControlParent", state.jobControlParent, 0],
  ] as const
  for (let at = 0; at < controls.length; at++) {
    const entry = controls[at]!,
      name = entry[0],
      cells = entry[1],
      index = entry[2]
    attempt(`${name}.store`, () => controlStore(cells, index, 9))
    attempt(`${name}.cas`, () => controlCas(cells, index, 0, 9))
    attempt(`${name}.add`, () => controlAdd(cells, index, 1))
    attempt(`${name}.exchange`, () => controlExchange(cells, index, 9))
  }
  attempt("outcome.claim", () => claimOutcome(state.signals.outcome, { kind: "exited", code: 99 }))
  attempt("jobOutcome.claim", () => claimOutcome(state.jobOutcome, { kind: "signaled", code: 9 }))
  attempt("client.spawn", () => client.spawn(client.pid, spawnRequest(-1)))
  attempt("client.exit", () => client.exit({ kind: "exited", code: 99 }))
  attempt("client.kill", () => client.kill(client.pid, 9))
  attempt("client.defaultSignal", () => client.defaultSignal(client.pid, 9))
  attempt("client.waitJob", () => client.waitJob(client.pid, client.job))
  return results
}

function readCaptured(state: ReturnType<typeof workerProcessState>): MutationResult[] {
  const { results, attempt } = capturedAttempts()
  const controls = [
    ["interrupt", state.signals.interrupt],
    ["requestedSignal", state.signals.requestedSignal],
    ["signalDisposition", state.signals.signalState],
    ["confirmed", state.confirmed],
    ["jobConfirmed", state.jobConfirmed],
    ["jobPending", state.jobPending],
    ["controlParent", state.controlParent],
    ["jobControlParent", state.jobControlParent],
  ] as const
  for (let at = 0; at < controls.length; at++) {
    const entry = controls[at]!,
      name = entry[0],
      cells = entry[1]
    attempt(`${name}.load`, () => controlLoad(cells))
    attempt(`${name}.wait`, () => controlWait(cells, 0, 0, 0))
    attempt(`${name}.notify`, () => controlNotify(cells))
  }
  const outcomes = [
    ["outcome", state.signals.outcome],
    ["jobOutcome", state.jobOutcome],
  ] as const
  for (let at = 0; at < outcomes.length; at++) {
    const entry = outcomes[at]!,
      name = entry[0],
      outcome = entry[1]
    attempt(`${name}.read`, () => readOutcome(outcome))
    attempt(`${name}.startStatus`, () => startStatus(outcome))
    attempt(`${name}.markStarted`, () => markStarted(outcome))
  }
  return results
}

function exerciseControls(state: ReturnType<typeof workerProcessState>): number {
  let exercised = 0
  const controls = [
    [state.signals.interrupt, 0],
    [state.signals.requestedSignal, 0],
    [state.signals.signalState, 64],
    [state.confirmed, 0],
    [state.jobConfirmed, 0],
    [state.jobPending, 0],
    [state.controlParent, 0],
    [state.jobControlParent, 0],
    [state.wake, 0],
  ] as const
  for (let at = 0; at < controls.length; at++) {
    const entry = controls[at]!,
      cells = entry[0],
      index = entry[1]
    const value = controlLoad(cells, index)
    equal(controlStore(cells, index, value), value, "live control store")
    equal(controlCas(cells, index, value, value), value, "live control CAS")
    equal(controlAdd(cells, index, 0), value, "live control add")
    equal(controlExchange(cells, index, value), value, "live control exchange")
    equal(controlWait(cells, index, value, 0), "timed-out", "live zero-duration control wait")
    controlNotify(cells, index)
    exercised++
  }
  assert(markStarted(state.signals.outcome), "live process can publish entry")
  equal(startStatus(state.signals.outcome), 0, "entry remains readable under guest replacements")
  return exercised
}

function spawnRequest(job: number): SpawnRequest {
  return { executable: "fixture", argv: ["fixture"], env: {}, cwd: "/", job, fds: [] }
}
export function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}
export function equal(actual: unknown, expected: unknown, label: string): void {
  assert(
    JSON.stringify(actual) === JSON.stringify(expected),
    `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
  )
}
