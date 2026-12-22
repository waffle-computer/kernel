import type {
  RuntimeWorkerMessage,
  RuntimeWorkerRequest,
  SleepRestoreSource,
} from "../browser/worker/contracts.js"
import { RestoreKind } from "../browser/worker/contracts.js"
import { MAIN_PRELOAD } from "../browser/worker/preload.js"
import type { SharedMemoryLedger } from "../memory/reservations.js"
import { bytes, declareSharedMemoryPlatform } from "../memory/reservations.js"
import { ChargeState } from "../memory/shared-guest.js"
import { OwnerControlType, OwnerPageType } from "../proc/owner/message-types.js"
import type { OwnerControlMessage, OwnerPageMessage } from "../proc/owner/service.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { createRuntimeWith, type RuntimeOptions } from "../runtime.js"
import { bounded } from "../testing/page-runner/driver.js"
import { readExit } from "./fixtures/exec-noop-guests.js"
import { withIsolatedLedger } from "./fixtures/fake-finalizer.js"
import { RuntimeQuotaHarness } from "./fixtures/main-spare-harness.js"
import { manualClock } from "./fixtures/manual-clock.js"
import { eventually } from "./fixtures/relay-lanes.js"
import { swapGlobalWorker } from "./helpers/test-worker.js"
import {
  lockPeer,
  READY,
  restoreGuest,
  type Ask,
  type GuestOptions,
} from "./sleep-restore-guest.js"

const HANG_MS = 30_000
const GUEST = "/bin/restore-guest"
const PEER = "/bin/lock-peer"
const EXEC_TARGET = "/bin/exec-target"

const platform = declareSharedMemoryPlatform({
  kind: "bounded",
  budgetBytes: bytes(512 * 1024 * 1024),
  counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
})

type Posted = OwnerControlMessage | RuntimeWorkerRequest
type Preload = { readonly type: typeof MAIN_PRELOAD }

function sleepSource(message: Posted): SleepRestoreSource | undefined {
  if (!("continuation" in message) || typeof message.continuation !== "object") return
  const { restore } = message.continuation
  return restore?.kind === RestoreKind.SLEEP ? restore : undefined
}

/** What the built-in Workers and the page say to each other, and one place to interfere. */
class Wire {
  readonly pages: OwnerPageMessage["type"][] = []
  readonly controls: OwnerControlMessage["type"][] = []
  readonly restores: SleepRestoreSource[] = []
  readonly guests: RuntimeWorkerMessage[] = []
  /** For each hidden image, whether its Worker had been preloaded. */
  readonly warm: boolean[] = []
  /** Workers that hold a guest image and have not exited yet. */
  readonly images = new Set<object>()
  /** See each guest image's bootstrap before its Worker does. Never keep the request. */
  onBootstrap?: (request: RuntimeWorkerRequest) => void
  /** Edit a hidden image's private snapshot copy on its way to the Worker. */
  onRestore?: (source: SleepRestoreSource) => void
  /** Hold the page's readiness until the returned promise settles. */
  onReady?: () => Promise<void> | undefined

  count(type: OwnerPageMessage["type"] | OwnerControlMessage["type"]): number {
    const seen = (this.pages as readonly string[]).concat(this.controls)
    return seen.filter((entry) => entry === type).length
  }

  /** Returns a promise when the message must wait. */
  posting(message: Posted): Promise<void> | undefined {
    if ("module" in message) this.onBootstrap?.(message)
    const source = sleepSource(message)
    if (source) {
      this.restores.push(source)
      this.onRestore?.(source)
      return
    }
    if (!("type" in message)) return
    const control = message as OwnerControlMessage
    this.controls.push(control.type)
    if (control.type === OwnerControlType.WAKE_READY) return this.onReady?.()
  }
}

const GUEST_WORKER = "waffle-preview1"
const OWNER_WORKER = "waffle-process-owner"

/** The global Worker, except that `wire` sees what guest images and the owner exchange. */
function watchedWorker(wire: Wire) {
  return class extends Worker {
    readonly #name: string | undefined
    #preloaded = false
    constructor(url: string | URL, options?: WorkerOptions) {
      super(url, options)
      this.#name = options?.name
      if (this.#name === GUEST_WORKER) {
        this.addEventListener("close", () => wire.images.delete(this))
        this.addEventListener("message", ({ data }: MessageEvent<RuntimeWorkerMessage>) =>
          wire.guests.push(data),
        )
      }
      if (this.#name !== OWNER_WORKER) return
      this.addEventListener("message", ({ data }: MessageEvent<OwnerPageMessage>) =>
        wire.pages.push(data.type),
      )
    }

    override postMessage(
      message: unknown,
      transfer?: Transferable[] | StructuredSerializeOptions,
    ): void {
      const send = () =>
        Array.isArray(transfer)
          ? super.postMessage(message, transfer)
          : super.postMessage(message, transfer)
      if (this.#name !== GUEST_WORKER && this.#name !== OWNER_WORKER) return send()
      const posted = message as Posted | Preload
      if ("type" in posted && posted.type === MAIN_PRELOAD) {
        this.#preloaded = true
        return send()
      }
      if ("module" in posted) wire.images.add(this)
      if (sleepSource(posted)) wire.warm.push(this.#preloaded)
      const held = wire.posting(posted)
      if (!held) return send()
      void held.then(send)
    }
  }
}

function pump(output: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder()
  const seen = { text: "" }
  const reader = output.getReader()
  void (async () => {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      seen.text += decoder.decode(value, { stream: true })
    }
  })().catch(() => {})
  return seen
}

export interface ShellOptions extends GuestOptions {
  readonly runtime?: Pick<RuntimeOptions, "workers">
  /** Keep a preloaded Worker standing, which needs the Web Locks that Bun lacks. */
  readonly preload?: boolean
  /** Counts the page's Workers and decides when each may start and leave. */
  readonly quota?: RuntimeQuotaHarness
  readonly onError?: (error: unknown) => void
}

async function openShell(
  wire: Wire,
  ledger: SharedMemoryLedger,
  options: ShellOptions,
  quota?: RuntimeQuotaHarness,
) {
  const [guest, peer] = await Promise.all([
    restoreGuest({ ...options, exec: EXEC_TARGET }),
    lockPeer(),
  ])
  const { clock, advance } = manualClock()
  const runtime = createRuntimeWith(
    { ...options.runtime, sharedMemory: platform, filesystem: { storage: "memory" } },
    {
      ...(options.onError ? { onError: options.onError } : {}),
      ...(options.preload && {
        mainSpareClock: clock,
        mainSpareLocks: () => quota!.locks as unknown as LockManager,
      }),
    },
  )
  const start = async () => {
    await installPrograms(runtime, [
      defineProgramPackage({
        name: "sleep-restore",
        programs: [
          { path: GUEST, source: async () => guest.bytes, prepared: guest.receipt },
          { path: PEER, source: async () => peer },
          { path: EXEC_TARGET, source: async () => readExit(1) },
        ],
      }),
    ])
    const terminal = runtime.openTerminal()
    const seen = pump(terminal.output)
    const command = runtime.spawn(GUEST, [], { terminal })
    let cursor = 0
    let slept = 0
    const failed = command.result.then((result) => {
      throw new Error(`guest ended: ${JSON.stringify(result)} after ${seen.text}`)
    })
    failed.catch(() => {})
    const during = <T>(promise: Promise<T>, label: string) =>
      bounded(Promise.race([promise, failed]), HANG_MS, label)

    async function reply(ask: string): Promise<number> {
      const mark = new RegExp(`${ask}=([0-9a-f]{8});`)
      const find = () => mark.exec(seen.text.slice(cursor))
      await during(
        eventually(() => find() !== null, true),
        `reply ${ask}`,
      )
      const match = find()!
      cursor += match.index + match[0].length
      return Number.parseInt(match[1]!, 16)
    }
    function send(ask: Ask): void {
      const line = new TextEncoder().encode(`${ask}\n`)
      if (terminal.write(line) !== line.length) throw new Error("terminal refused input")
    }
    await reply(READY)
    return {
      runtime,
      ledger,
      wire,
      command,
      send,
      reply,
      /** Moves the clock that ends an idle spare. */
      advance,
      /** Resolves once this sleep's image is physically gone and its lane is back on the page. */
      async asleep(): Promise<void> {
        const target = ++slept
        await during(
          eventually(
            () =>
              wire.count(OwnerPageType.SLEEP_COMMITTED) >= target &&
              ledger.snapshot().holders.some(isIdleTable),
            true,
          ),
          "sleep",
        )
      },
      async ask(request: Ask): Promise<number> {
        send(request)
        return reply(request)
      },
      async heldLocks(): Promise<number | null | undefined> {
        const { exit } = await bounded(runtime.run(PEER), HANG_MS, "lock peer")
        return exit && "code" in exit ? exit.code : undefined
      },
    }
  }
  return { runtime, start }
}

type Holder = ReturnType<SharedMemoryLedger["snapshot"]>["holders"][number]
const isIdleTable = ({ label, state }: Holder) =>
  label === "filesystem-slot-table" && state === ChargeState.Idle

export type RestoreShell = Awaited<ReturnType<Awaited<ReturnType<typeof openShell>>["start"]>>

/** Run the guest in a real runtime with its own ledger, whose receipts arrive only on request. */
export function withRestoreShell(
  run: (shell: RestoreShell, receipts: () => number) => Promise<void>,
  options: ShellOptions = {},
): Promise<void> {
  return withIsolatedLedger(platform, async ({ ledger, fireAllReceipts }) => {
    const wire = new Wire()
    const quota = options.quota ?? (options.preload ? new RuntimeQuotaHarness() : undefined)
    const uninstall = quota?.install()
    const restore = swapGlobalWorker(watchedWorker(wire))
    const { runtime, start } = await openShell(wire, ledger, options, quota)
    try {
      await run(await start(), fireAllReceipts)
    } finally {
      restore()
      uninstall?.()
      await runtime.dispose()
    }
  })
}
