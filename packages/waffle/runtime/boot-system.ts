import { allocateSharedControl } from "../memory/control.js"
import { RIGHTS_TTY } from "../core/rights.js"
import {
  createBootedTerminalShell,
  validateTerminalDimension,
  type BootedTerminal,
  type OpenTerminalOptions,
} from "../core/terminal-handle.js"
import { commandTransferBytes } from "../proc/command-transfer.js"
import { atomicsWaitAsync } from "../proc/intrinsics/host.js"
import { BootOutcomeKind, type BootOutcome } from "../proc/directory/boot-state.js"
import { ResourceKind } from "../proc/owner/resource-kind.js"
import { waitTaskTurn } from "../proc/supervisor/task-turn.js"
import {
  checkedProcessCwd,
  CommandPrograms,
  FIRST_IMAGE_GENERATION,
  type SpawnRequest,
} from "../proc/types.js"
import {
  createWorkerProcessTransport,
  workerProcessState,
  type WorkerDescriptorBinding,
  type WorkerProcessTransport,
} from "../proc/worker-client.js"
import type { WorkerTtyDescriptorToken } from "../proc/worker-pipes.js"
import type { GraphicsSession, Runtime } from "../runtime.js"
import {
  commandDisposalSignal,
  commandOwners,
  releaseCommandRoot,
} from "../browser/command-owner.js"
import { createHostTerminalBackend } from "../browser/host-terminal.js"
import type { BrowserProcessBroker } from "../browser/process-broker.js"

export type { BootOutcome }

const BOOT_INIT_PID = 1
const DEFAULT_GUEST_UID = 1000
const DEFAULT_GUEST_GID = 1000
const DEFAULT_TERMINAL_COLS = 80
const DEFAULT_TERMINAL_ROWS = 24
const CLEANUP_POLL_MS = 25
const STDIO_FDS = [0, 1, 2] as const

const GUEST_TTY_OWNER = Object.freeze({
  uid: DEFAULT_GUEST_UID,
  gid: DEFAULT_GUEST_GID,
})

export interface BootOptions {
  readonly args?: readonly string[]
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string>>
  readonly console?: OpenTerminalOptions
  readonly programs?: CommandPrograms
  readonly graphics?: GraphicsSession
}

export interface BootedSystem {
  /** Primary console PTY (slot 0, backing `/dev/console` and `/dev/pts/0`). */
  readonly console: BootedTerminal
  /** Initial image generation of PID 1 (for authenticating the host lifecycle socket). */
  readonly initImageGeneration: number
  /** Open an additional host PTY master inside PID 1's shared `TtyTable` (`/dev/pts/N`). */
  openTerminal(options?: OpenTerminalOptions): BootedTerminal
  /**
   * Resolves once PID 1 and all descendants have terminated and retired. The terminals' `output`
   * streams then hold everything the programs wrote, and their end.
   */
  readonly result: Promise<BootOutcome>
  /** Forced firmware stop (host SIGKILL with `force: true`, bypassing PID 1 immunity). */
  forceStop(): Promise<BootOutcome>
}

function validateBootOptions(
  executable: string,
  options?: BootOptions,
): {
  readonly executable: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: Record<string, string>
  readonly consoleCols: number
  readonly consoleRows: number
  readonly programs: CommandPrograms
  readonly graphics?: GraphicsSession
} {
  if (typeof executable !== "string" || executable.length === 0) {
    throw new TypeError("Boot executable must be a non-empty string")
  }
  if (options !== undefined && (options === null || typeof options !== "object")) {
    throw new TypeError("Boot options must be an object")
  }
  const consoleOpts = options?.console ?? {}
  if (consoleOpts === null || typeof consoleOpts !== "object") {
    throw new TypeError("Boot console options must be an object")
  }
  const consoleCols = validateTerminalDimension(consoleOpts.cols ?? DEFAULT_TERMINAL_COLS, "cols")
  const consoleRows = validateTerminalDimension(consoleOpts.rows ?? DEFAULT_TERMINAL_ROWS, "rows")
  const cwd = checkedProcessCwd(options?.cwd ?? "/")
  const args = options?.args ? Array.from(options.args, String) : []
  const env: Record<string, string> = {}
  if (options?.env) {
    for (const [key, value] of Object.entries(options.env)) env[key] = String(value)
  }
  const programs = options?.programs ?? CommandPrograms.BYTE_BACKED
  if (programs !== CommandPrograms.BYTE_BACKED && programs !== CommandPrograms.GUEST) {
    throw new TypeError("Invalid boot programs policy")
  }
  return {
    executable,
    args,
    cwd,
    env,
    consoleCols,
    consoleRows,
    programs,
    ...(options?.graphics ? { graphics: options.graphics } : {}),
  }
}

async function waitForBootCleanup(
  runtime: Runtime,
  broker: BrowserProcessBroker,
  root: WorkerProcessTransport,
): Promise<void> {
  const wake = workerProcessState(root).wake
  for (;;) {
    const fault = broker.processFault()
    if (fault) {
      releaseCommandRoot(root)
      await broker.processFaultSettled()
      throw fault.error
    }
    if (runtime.disposed) return
    const expected = Atomics.load(wake, 0)
    if (broker.checkBootCleanup(root)) return
    await waitTaskTurn(atomicsWaitAsync(wake, 0, expected, CLEANUP_POLL_MS))
  }
}

/**
 * End the system's terminals as Linux does when their programs are gone: output the programs wrote
 * stays readable, then the stream ends. The rest of each queue (at most `TTY_OUTPUT_CAP` bytes)
 * moves to the page's stream, so this never waits for the host to read. A stopped process owner
 * rejects the reads, which ends the stream after what the page already has. A terminal that fails
 * to drain reports it through its own `closeAndDrain()`: it neither keeps the others from ending
 * nor replaces the system's outcome or the process owner's fault.
 */
async function endBootTerminals(
  consoleTerminal: BootedTerminal | undefined,
  extraTerminals: Set<BootedTerminal>,
): Promise<void> {
  const terminals = Array.from(extraTerminals)
  if (consoleTerminal) terminals.push(consoleTerminal)
  extraTerminals.clear()
  await Promise.allSettled(terminals.map((terminal) => terminal.closeAndDrain()))
}

async function runBootTeardown(
  runtime: Runtime,
  broker: BrowserProcessBroker,
  root: WorkerProcessTransport,
  consoleTerminal: BootedTerminal | undefined,
  extraTerminals: Set<BootedTerminal>,
): Promise<void> {
  const initialFault = broker.processFault()
  if (initialFault) {
    await endBootTerminals(consoleTerminal, extraTerminals)
    releaseCommandRoot(root)
    await broker.processFaultSettled()
    throw initialFault.error
  }
  if (runtime.disposed) {
    await endBootTerminals(consoleTerminal, extraTerminals)
    releaseCommandRoot(root)
    await runtime.dispose()
    return
  }
  try {
    broker.stopCommandRoot(root)
    await waitForBootCleanup(runtime, broker, root)
  } catch (error) {
    // Keep unproven root/image resources retained on the broker instead of calling retireBootRoot.
    await endBootTerminals(consoleTerminal, extraTerminals)
    releaseCommandRoot(root)
    if (runtime.disposed) await runtime.dispose().catch(() => {})
    throw error
  }
  await endBootTerminals(consoleTerminal, extraTerminals)
  const faultAfterCleanup = broker.processFault()
  if (faultAfterCleanup) {
    releaseCommandRoot(root)
    await broker.processFaultSettled()
    throw faultAfterCleanup.error
  }
  if (runtime.disposed) {
    releaseCommandRoot(root)
    await runtime.dispose()
    return
  }
  try {
    await broker.retireBootRoot(root)
  } finally {
    releaseCommandRoot(root)
  }
  const faultAfterRetire = broker.processFault()
  if (faultAfterRetire) {
    await broker.processFaultSettled()
    throw faultAfterRetire.error
  }
}

function createBootTerminal(
  runtime: Runtime,
  broker: BrowserProcessBroker,
  root: WorkerProcessTransport,
  cols: number,
  rows: number,
  isConsole: boolean,
  onBackend?: (backend: ReturnType<typeof createHostTerminalBackend>) => void,
  onClose?: () => void,
): BootedTerminal {
  return createBootedTerminalShell({
    runtime,
    disposeSignal: commandDisposalSignal(runtime),
    cols,
    rows,
    ...(onClose ? { onClose } : {}),
    loadBackend: async (initialCols, initialRows, isClosed) => {
      const backend = createHostTerminalBackend(runtime, initialCols, initialRows, isClosed, {
        sharedRoot: {
          broker,
          root,
          owner: GUEST_TTY_OWNER,
          ...(isConsole ? { console: true } : {}),
        },
      })
      onBackend?.(backend)
      return backend
    },
  })
}

function bindConsoleStdio(
  root: WorkerProcessTransport,
  transfer: Awaited<ReturnType<BrowserProcessBroker["retainHostSlaveTransfer"]>>,
): void {
  const token: WorkerTtyDescriptorToken = {
    kind: ResourceKind.TTY,
    slot: transfer.slot,
    generation: transfer.generation,
    endpointId: transfer.endpointId,
    role: transfer.role,
    fdflags: allocateSharedControl(4),
    transferId: transfer.transferId,
  }
  const bindings: WorkerDescriptorBinding[] = STDIO_FDS.map((fd) => ({
    fd,
    reference: 0,
    rightsBase: RIGHTS_TTY,
    rightsInheriting: 0n,
  }))
  root.resources.length = 0
  root.resources.push(token)
  root.bindings.length = 0
  for (const binding of bindings) root.bindings.push(binding)
}

/** Boot a real PID 1 init process inside `runtime` with `/dev/console` and guest-owned PTYs. */
export async function bootRuntimeSystem(
  runtime: Runtime,
  executable: string,
  options?: BootOptions,
): Promise<BootedSystem> {
  if (runtime.disposed) throw new Error("Runtime is disposed")
  const config = validateBootOptions(executable, options)
  const channel = commandOwners.get(runtime)
  if (!channel) throw new Error("Runtime has no command owner")
  const displayReady = config.graphics ? runtime.display() : undefined
  void displayReady?.catch(() => {})
  const ownerReady = channel().then(async (resolved) => {
    if (runtime.disposed) throw new Error("Runtime is disposed")
    await resolved.broker.ready()
    if (runtime.disposed) throw new Error("Runtime is disposed")
    return resolved
  })
  const [owner, display] = await Promise.all([ownerReady, displayReady])
  if (runtime.disposed) throw new Error("Runtime is disposed")
  const graphicsBinding =
    config.graphics && display ? { session: config.graphics, display } : undefined

  const transport = createWorkerProcessTransport({
    identity: runtime.identities.buffer,
    foreground: true,
    cwd: config.cwd,
    reaperPid: BOOT_INIT_PID,
  })
  if (transport.pid !== BOOT_INIT_PID) {
    throw new Error("runtime.boot() requires PID 1 to be unallocated")
  }
  const root: WorkerProcessTransport = {
    ...transport,
    hostPrograms: config.programs,
    commandTransfer: allocateSharedControl(commandTransferBytes(transport.directory)),
  }
  const filesystem = owner.identity()
  const argv = [config.executable].concat(config.args)
  let adopted = false
  let consoleTerminal: BootedTerminal | undefined
  let cleanupSubscriptions: (() => void) | undefined
  try {
    await owner.broker.adoptBootRoot(
      root,
      {
        filesystem,
        memory: [],
        program: { executable: config.executable, argv },
      },
      config.programs,
      config.graphics ? undefined : { executable: config.executable, cwd: config.cwd },
    )
    adopted = true

    const consoleBackendDeferred =
      Promise.withResolvers<ReturnType<typeof createHostTerminalBackend>>()
    consoleTerminal = createBootTerminal(
      runtime,
      owner.broker,
      root,
      config.consoleCols,
      config.consoleRows,
      true,
      (backend) => consoleBackendDeferred.resolve(backend),
    )
    const consoleBackend = await consoleBackendDeferred.promise
    const consoleInfo = await consoleBackend.openedEndpoint()
    const slaveTransfer = await owner.broker.retainHostSlaveTransfer(
      root.pid,
      consoleInfo.endpointId,
    )
    bindConsoleStdio(root, slaveTransfer)

    const resultDeferred = Promise.withResolvers<BootOutcome>()
    void resultDeferred.promise.catch(() => {})
    const extraTerminals = new Set<BootedTerminal>()
    let teardownStarted = false
    let settledOutcome: BootOutcome | undefined
    const disposeSignal = commandDisposalSignal(runtime)

    let unsubscribeTransition = (): void => {}
    let unsubscribeFault = (): void => {}
    const onRuntimeDispose = (): void => {
      const existingFault = owner.broker.processFault()
      if (existingFault) {
        failTeardown(existingFault.error, true)
        return
      }
      finishTeardown(settledOutcome ?? { kind: BootOutcomeKind.STOPPED })
    }
    const unsubscribeAll = (): void => {
      unsubscribeTransition()
      unsubscribeFault()
      disposeSignal.removeEventListener("abort", onRuntimeDispose)
    }
    cleanupSubscriptions = unsubscribeAll

    const settleFailure = async (joinFaultTeardown: boolean): Promise<unknown> => {
      await endBootTerminals(consoleTerminal, extraTerminals)
      releaseCommandRoot(root)
      return joinFaultTeardown ? owner.broker.processFaultSettled() : undefined
    }
    const failTeardown = (error: unknown, joinFaultTeardown: boolean): void => {
      if (teardownStarted) return
      teardownStarted = true
      unsubscribeAll()
      // A failure during cleanup must not replace the original failure.
      const reject = resultDeferred.reject.bind(undefined, error)
      void settleFailure(joinFaultTeardown).then(reject, reject)
    }

    const finishTeardown = (outcome: BootOutcome): void => {
      if (teardownStarted) return
      const existingFault = owner.broker.processFault()
      if (existingFault) {
        failTeardown(existingFault.error, true)
        return
      }
      teardownStarted = true
      settledOutcome = outcome
      unsubscribeAll()
      void runBootTeardown(runtime, owner.broker, root, consoleTerminal, extraTerminals).then(
        () => resultDeferred.resolve(outcome),
        (error) => resultDeferred.reject(error),
      )
    }

    unsubscribeTransition = owner.broker.onBootTransition(root.pid, (outcome) => {
      finishTeardown(outcome)
    })
    unsubscribeFault = owner.broker.onProcessFault((error) => {
      failTeardown(error, true)
    })
    if (disposeSignal.aborted) onRuntimeDispose()
    else disposeSignal.addEventListener("abort", onRuntimeDispose, { once: true })

    const initRequest: SpawnRequest = {
      executable: config.executable,
      processKind: "process",
      argv,
      env: config.env,
      cwd: config.cwd,
      job: workerProcessState(root).job,
      fds: [],
      hostPrograms: config.programs,
    }
    await owner.broker.startBootInit(root, initRequest, config.programs, graphicsBinding)

    const forceStop = (): Promise<BootOutcome> => {
      if (teardownStarted) return resultDeferred.promise
      const existingFault = owner.broker.processFault()
      if (existingFault) {
        failTeardown(existingFault.error, true)
        return resultDeferred.promise
      }
      if (runtime.disposed) {
        finishTeardown({ kind: BootOutcomeKind.STOPPED })
        return resultDeferred.promise
      }
      let pending: Promise<BootOutcome>
      try {
        pending = owner.broker.bootForceStop(root.pid)
      } catch (error) {
        const fault = owner.broker.processFault()
        failTeardown(fault ? fault.error : error, fault !== undefined)
        return resultDeferred.promise
      }
      void pending.then(
        (outcome) => finishTeardown(outcome),
        (error) => {
          const fault = owner.broker.processFault()
          if (fault) {
            failTeardown(fault.error, true)
            return
          }
          if (runtime.disposed) {
            finishTeardown(settledOutcome ?? { kind: BootOutcomeKind.STOPPED })
            return
          }
          failTeardown(error, false)
        },
      )
      return resultDeferred.promise
    }

    const system: BootedSystem = {
      console: consoleTerminal,
      initImageGeneration: FIRST_IMAGE_GENERATION,
      openTerminal(termOptions = {}): BootedTerminal {
        if (runtime.disposed) throw new Error("Runtime is disposed")
        if (teardownStarted) throw new Error("Booted system is stopped")
        if (termOptions === null || typeof termOptions !== "object") {
          throw new TypeError("Terminal options must be an object")
        }
        const cols = validateTerminalDimension(termOptions.cols ?? DEFAULT_TERMINAL_COLS, "cols")
        const rows = validateTerminalDimension(termOptions.rows ?? DEFAULT_TERMINAL_ROWS, "rows")
        const terminal: BootedTerminal = createBootTerminal(
          runtime,
          owner.broker,
          root,
          cols,
          rows,
          false,
          undefined,
          () => {
            extraTerminals.delete(terminal)
          },
        )
        extraTerminals.add(terminal)
        void terminal.ready.catch(() => {
          extraTerminals.delete(terminal)
        })
        return terminal
      },
      result: resultDeferred.promise,
      forceStop,
    }
    return Object.freeze(system)
  } catch (error) {
    cleanupSubscriptions?.()
    consoleTerminal?.close()
    const faulted = owner.broker.processFault() !== undefined
    if (!adopted && !runtime.disposed) {
      runtime.filesystem.revoke(filesystem)
      runtime.filesystem.reap(filesystem)
      owner.broker.commandRootFailed(root.pid, filesystem)
    } else if (adopted && !runtime.disposed && !faulted) {
      await owner.broker.retireBootRoot(root).catch(() => {})
    }
    releaseCommandRoot(root)
    throw error
  }
}
