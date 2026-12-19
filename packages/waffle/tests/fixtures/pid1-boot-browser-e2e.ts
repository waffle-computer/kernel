import { BootOutcomeKind, PowerAction } from "../../core/control/boot-types.js"
import { createRuntime, type Runtime, type WorkerSource } from "../../runtime.js"
import { ProcessExitKind } from "../../proc/types.js"
import { disksDirectory } from "../../testing/storage-allocation.js"
import { expected, QUEUE } from "./console-writer.js"
import { openLocalServiceSession } from "./local-listener-session.js"
import {
  BOOT_GUEST_PATHS,
  BOOT_LOCAL_SOCKET_NAME,
  type BootBrowserGuests,
} from "./pid1-boot-browser-guests.js"

interface Pid1BootBrowserOptions {
  readonly guests: BootBrowserGuests
  readonly fsWorker: WorkerSource
  readonly processOwnerWorker: WorkerSource
  readonly preview1Worker: WorkerSource
}

export interface Pid1BootBrowserApi {
  run(options: Pid1BootBrowserOptions): Promise<Pid1BootBrowserReport>
}

export interface Pid1BootBrowserReport {
  readonly opfsSyncAndConsole: string
  readonly lifecycleAndReboot: string
  readonly haltAction: string
  readonly crashAndTerminalDrain: string
  readonly lastConsoleOutput: string
  readonly localSocketCredentials: string
  readonly libraryModeEnosys: string
}

const DECODER = new TextDecoder()
/** Boots per kind of reader: the end of the output used to go missing in some runs only. */
const OUTPUT_ROUNDS = 5

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

async function createBootRuntime(
  options: Pid1BootBrowserOptions,
  filesystem: { readonly storage: "memory" } | { readonly storage: "opfs"; readonly name: string },
  installGuests = true,
): Promise<Runtime> {
  const runtime = createRuntime({
    workers: {
      fs: options.fsWorker,
      processOwner: options.processOwnerWorker,
    },
    filesystem,
  })
  runtime.registerAdapter("pid1-boot-test", async (context, service) =>
    service.launchWorker(context, {
      worker: options.preview1Worker,
      request: {
        module: context.module,
        args: context.request.argv,
        env: context.request.env,
        interruptible: context.interruptible,
      },
    }),
  )
  if (!installGuests) return runtime
  for (const [program, source] of Object.entries(options.guests)) {
    runtime.registerProgram(program, { adapter: "pid1-boot-test", source })
    await runtime.filesystem.writeFile(program, source, { mode: 0o755 })
  }
  return runtime
}

function drainTerminal(terminal: { readonly output: ReadableStream<Uint8Array> }): {
  readonly promise: Promise<string>
} {
  const reader = terminal.output.getReader()
  const promise = (async () => {
    let text = ""
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      text += DECODER.decode(next.value, { stream: true })
    }
    text += DECODER.decode()
    return text
  })()
  return { promise }
}

async function removeOpfsNamespace(name: string): Promise<void> {
  try {
    await (await disksDirectory())?.removeEntry(name, { recursive: true })
  } catch (error) {
    if (error instanceof DOMException && error.name === "NotFoundError") return
    throw error
  }
}

async function runOpfsSyncAndConsole(options: Pid1BootBrowserOptions): Promise<string> {
  const workspace = `pid1-boot-opfs-${crypto.randomUUID()}`
  try {
    const first = await createBootRuntime(options, { storage: "opfs", name: workspace })
    await first.filesystem.writeFile("/persisted.txt", new Uint8Array(), { mode: 0o666 })
    let consoleText = ""
    try {
      const booted = await first.boot(BOOT_GUEST_PATHS.initOpfsSync)
      const consoleDrain = drainTerminal(booted.console)
      const outcome = await booted.result
      assert(
        outcome.kind === BootOutcomeKind.POWER_ACTION && outcome.action === PowerAction.PowerOff,
        `expected poweroff outcome, got ${JSON.stringify(outcome)}`,
      )
      await booted.console.closeAndDrain()
      consoleText = (await consoleDrain.promise).replaceAll("\r\n", "\n")
      assert(
        consoleText.includes("opfs-console-ok") &&
          consoleText.includes("Pid:\t1\n") &&
          consoleText.includes("PPid:\t0\n"),
        `unexpected /dev/console output: ${JSON.stringify(consoleText)}`,
      )
    } finally {
      await first.dispose()
    }

    const second = await createBootRuntime(options, { storage: "opfs", name: workspace }, false)
    try {
      const persisted = DECODER.decode(await second.filesystem.readFile("/persisted.txt"))
      assert(
        persisted === "synced-via-pid1\n",
        `expected persisted OPFS payload after sync(2), got ${JSON.stringify(persisted)}`,
      )
    } finally {
      await second.dispose()
    }
    return "ok"
  } finally {
    await removeOpfsNamespace(workspace)
  }
}

async function runLifecycleAndReboot(options: Pid1BootBrowserOptions): Promise<string> {
  const runtime = await createBootRuntime(options, { storage: "memory" })
  try {
    const booted = await runtime.boot(BOOT_GUEST_PATHS.initLifecycle)
    const outcome = await booted.result
    assert(
      outcome.kind === BootOutcomeKind.POWER_ACTION && outcome.action === PowerAction.Reboot,
      `expected reboot outcome, got ${JSON.stringify(outcome)}`,
    )
    await booted.console.closeAndDrain()
    return "ok"
  } finally {
    await runtime.dispose()
  }
}

async function runHaltAction(options: Pid1BootBrowserOptions): Promise<string> {
  const runtime = await createBootRuntime(options, { storage: "memory" })
  try {
    const booted = await runtime.boot(BOOT_GUEST_PATHS.initHalt)
    const outcome = await booted.result
    assert(
      outcome.kind === BootOutcomeKind.POWER_ACTION && outcome.action === PowerAction.Halt,
      `expected halt outcome, got ${JSON.stringify(outcome)}`,
    )
    await booted.console.closeAndDrain()
    return "ok"
  } finally {
    await runtime.dispose()
  }
}

async function runCrashAndTerminalDrain(options: Pid1BootBrowserOptions): Promise<string> {
  const runtime = await createBootRuntime(options, { storage: "memory" })
  try {
    const booted = await runtime.boot(BOOT_GUEST_PATHS.initCrash)
    const secondary = booted.openTerminal({ cols: 80, rows: 24 })
    const secondaryDrain = drainTerminal(secondary)
    const ready = await secondary.ready
    assert(
      ready.slavePath.startsWith("/dev/pts/") && ready.generation > 0,
      `unexpected openTerminal ready metadata: ${JSON.stringify(ready)}`,
    )
    await secondary.closeAndDrain()
    await secondaryDrain.promise

    const outcome = await booted.result
    assert(
      outcome.kind === BootOutcomeKind.INIT_EXITED,
      `expected init-exited on crashed PID 1, got ${JSON.stringify(outcome)}`,
    )
    await booted.console.closeAndDrain()
    return "ok"
  } finally {
    await runtime.dispose()
  }
}

/** PID 1 writes a whole terminal queue and exits; the host reads during the run or after it. */
async function runLastConsoleOutput(options: Pid1BootBrowserOptions): Promise<string> {
  const text = DECODER.decode(expected(QUEUE))
  const check = async (readsLate: boolean): Promise<void> => {
    const runtime = await createBootRuntime(options, { storage: "memory" })
    try {
      const booted = await runtime.boot(BOOT_GUEST_PATHS.initConsoleOutput)
      if (readsLate) await booted.result
      const received = await drainTerminal(booted.console).promise
      const reader = readsLate ? "late" : "constant"
      assert(received === text, `a ${reader} reader got ${received.length} of ${QUEUE} bytes`)
      await booted.result
    } finally {
      await runtime.dispose()
    }
  }
  for (let round = 0; round < OUTPUT_ROUNDS; round++) {
    await check(false)
    await check(true)
  }
  return "ok"
}

async function runLocalSocketCredentials(options: Pid1BootBrowserOptions): Promise<string> {
  const runtime = await createBootRuntime(options, { storage: "memory" })
  try {
    const session = await openLocalServiceSession(runtime, BOOT_LOCAL_SOCKET_NAME)
    try {
      const booted = await runtime.boot(BOOT_GUEST_PATHS.initLocalCreds)
      const expectAccepted = async () => {
        const event = await Promise.race([
          session.nextEvent(),
          booted.result.then((outcome) => {
            throw new Error(`booted system exited before accept: ${JSON.stringify(outcome)}`)
          }),
        ])
        assert(event.op === "accepted", `expected accepted event, got ${event.op}`)
        return event
      }
      const first = await expectAccepted()
      assert(
        first.credentials.pid === 1,
        `expected PID 1 credentials, got ${first.credentials.pid}`,
      )
      assert(
        first.generation === booted.initImageGeneration,
        `expected generation ${booted.initImageGeneration}, got ${first.generation}`,
      )
      const child = await expectAccepted()
      assert(child.credentials.pid > 1, `expected child pid > 1, got ${child.credentials.pid}`)
      const afterExec = await expectAccepted()
      assert(
        afterExec.credentials.pid === 1,
        `expected post-exec PID 1 credentials, got ${afterExec.credentials.pid}`,
      )
      assert(
        afterExec.generation !== undefined && afterExec.generation > booted.initImageGeneration,
        `expected post-exec generation > ${booted.initImageGeneration}, got ${afterExec.generation}`,
      )
      const outcome = await booted.result
      assert(
        outcome.kind === BootOutcomeKind.POWER_ACTION && outcome.action === PowerAction.PowerOff,
        `expected poweroff outcome, got ${JSON.stringify(outcome)}`,
      )
      await booted.console.closeAndDrain()
      return "ok"
    } finally {
      await session.close()
    }
  } finally {
    await runtime.dispose()
  }
}

async function runLibraryModeEnosys(options: Pid1BootBrowserOptions): Promise<string> {
  const runtime = await createBootRuntime(options, { storage: "memory" })
  try {
    const { exit } = await runtime.run(BOOT_GUEST_PATHS.libraryCheck, [])
    assert(
      exit?.kind === ProcessExitKind.EXITED && exit.code === 0,
      `expected library-mode check exit 0, got ${JSON.stringify(exit)}`,
    )
    return "ok"
  } finally {
    await runtime.dispose()
  }
}

async function runPid1BootBrowserScenarios(
  options: Pid1BootBrowserOptions,
): Promise<Pid1BootBrowserReport> {
  return {
    opfsSyncAndConsole: await runOpfsSyncAndConsole(options),
    lifecycleAndReboot: await runLifecycleAndReboot(options),
    haltAction: await runHaltAction(options),
    crashAndTerminalDrain: await runCrashAndTerminalDrain(options),
    lastConsoleOutput: await runLastConsoleOutput(options),
    localSocketCredentials: await runLocalSocketCredentials(options),
    libraryModeEnosys: await runLibraryModeEnosys(options),
  }
}

;(globalThis as { __wafflePid1Boot?: Pid1BootBrowserApi }).__wafflePid1Boot = {
  run: runPid1BootBrowserScenarios,
}
