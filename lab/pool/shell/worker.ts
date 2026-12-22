// Entry of every lab Worker: pool Workers run programs, the driver starts commands and times them.
import { Tree } from "../guest/files.ts"
import { type HostOptions, type Program, WorkerHost } from "../guest/worker-host.ts"
import { Condemned, Kernel } from "../kernel/kernel.ts"
import { Driver, type Command } from "./driver.ts"
import { holdForLife } from "./lifetime.ts"

/** How a Worker without work waits. */
export enum Idle {
  Block = "block",
  /** Atomics.wait for at most 100 ms, then a small allocation, then again. */
  Timed = "timed",
  Async = "async",
  Message = "message",
}
export interface Setup {
  readonly role: "pool" | "driver"
  readonly shared: SharedArrayBuffer
  readonly worker: number
  readonly programs: readonly Program[]
  readonly files: Readonly<Record<string, Uint8Array>>
  readonly options: HostOptions
  readonly idle: Idle
  readonly lockName?: string
  /** One port to each Worker, by its number. Only for `Idle.Message`. */
  readonly ports?: readonly (MessagePort | undefined)[]
}
const TIMED_WAIT_MS = 100
const SCRATCH_BYTES = 1024

function connect(kernel: Kernel, ports: Setup["ports"]): (() => Promise<void>) | undefined {
  if (!ports) return undefined
  let arrived = false
  let wake: (() => void) | undefined
  kernel.wakeWorker = (worker) => ports[worker]?.postMessage(0)
  for (const port of ports) {
    if (!port) continue
    port.onmessage = () => {
      arrived = true
      wake?.()
    }
  }
  return async () => {
    if (!arrived) await new Promise<void>((resolve) => (wake = resolve))
    arrived = false
    wake = undefined
  }
}

let kept: ArrayBuffer | undefined
async function pool(setup: Setup): Promise<never> {
  const { idle, options } = setup
  if (setup.lockName) await holdForLife(setup.lockName)
  const kernel = new Kernel(setup.shared, setup.worker)
  const tree = new Tree(setup.programs.map(({ name }) => name), setup.files)
  const host = new WorkerHost(kernel, tree, setup.programs, options)
  const message = connect(kernel, setup.ports)
  for (const index of setup.programs.keys()) kernel.addModule(index)
  self.postMessage("up")
  for (;;) {
    host.drain()
    if (idle === Idle.Block) kernel.parkWorker(options.spins)
    if (idle === Idle.Timed) {
      kernel.parkWorker(options.spins, TIMED_WAIT_MS)
      kept = new ArrayBuffer(SCRATCH_BYTES)
    }
    if (idle === Idle.Async) await kernel.parkWorkerAsync()
    if (idle === Idle.Message) await message!()
  }
}

function drive(setup: Setup): void {
  const kernel = new Kernel(setup.shared, setup.worker)
  connect(kernel, setup.ports)
  const driver = new Driver(kernel, setup.programs)
  self.onmessage = (event: MessageEvent<Command>) => {
    try {
      self.postMessage(driver.run(event.data))
    } catch (error) {
      self.postMessage({ failed: String((error as Error).stack ?? error) })
    }
  }
  self.postMessage("up")
}

export const scratch = () => kept
if (typeof document === "undefined")
  self.onmessage = async (event: MessageEvent<Setup>) => {
    if (event.data.role === "driver") return drive(event.data)
    await pool(event.data).catch((error) => {
      // Told to stop. Whoever did that also calls terminate().
      if (!(error instanceof Condemned)) throw error
    })
  }
