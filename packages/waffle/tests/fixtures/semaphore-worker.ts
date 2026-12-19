import { SignalDispatchKind, type SignalDispatchResult } from "../../core/control/signal-restart.js"
import { releaseOriginOfd } from "../../core/open-file.js"
import { NodeKinds } from "../../core/node-kinds.js"
import { RIGHT_FD_READ, RIGHTS_ALL } from "../../core/rights.js"
import { CLOCK_REALTIME, nowNs } from "../../core/wasi/constants.js"
import { installLibcProfile } from "../../core/wasi/libc-profile.js"
import { SemWaitMode } from "../../core/wasi/semaphore-constants.js"
import { Wasi } from "../../core/wasi.js"
import { VfsRuntimeClient, type VfsConnection } from "../../vfs/runtime-bridge.js"
import { guestFunction, guestModule } from "./publication-wasm.js"

/** The cells a test uses to act on a worker whose thread is blocked. */
export const SemaphoreWorkerCell = {
  /** Nonzero while a signal with a handler is pending. */
  SIGNAL: 0,
  /** Nonzero while the process is stopped. */
  STOPPED: 1,
  /** Handlers run so far. */
  HANDLED: 2,
} as const
export const SEMAPHORE_WORKER_CELLS = 3

/** What the pending signal's handler does, and whether its action has `SA_RESTART`. */
export interface TestHandler {
  readonly restart: boolean
  readonly posts?: number
}

export type SemaphoreCommand =
  | { readonly op: "open"; readonly path: string; readonly directory?: boolean }
  | { readonly op: "attach"; readonly fd: number; readonly out?: number }
  | { readonly op: "detach" | "post"; readonly id: number }
  | { readonly op: "value"; readonly id: number; readonly out?: number }
  | {
      readonly op: "wait"
      readonly id: number
      readonly mode: number
      /** From now, on the clock the import reads. */
      readonly timeoutMs?: number
      readonly handler?: TestHandler
    }
  | { readonly op: "takeMany" | "postMany"; readonly id: number; readonly times: number }
  | {
      readonly op: "alternate"
      readonly take: number
      readonly give: number
      readonly times: number
    }

export interface SemaphoreWorkerInit {
  readonly connection: VfsConnection
  readonly park: SharedArrayBuffer
  readonly cells: SharedArrayBuffer
  /** Another thread of a process that already has its preopened root. */
  readonly thread: boolean
}

const OUT = 64
const NS_PER_MS = 1_000_000n

function createGuest({ connection, park, cells, thread }: SemaphoreWorkerInit) {
  const parkWord = new Int32Array(park)
  const state = new Int32Array(cells)
  const client = new VfsRuntimeClient(connection, parkWord)
  const memory = new WebAssembly.Memory({ initial: 4 })
  let handler: TestHandler | undefined

  const dispatchPendingSignals = (): SignalDispatchResult => {
    if (!handler) return { kind: SignalDispatchKind.noDispatcher }
    const pending = Atomics.exchange(state, SemaphoreWorkerCell.SIGNAL, 0) !== 0
    if (pending) {
      Atomics.add(state, SemaphoreWorkerCell.HANDLED, 1)
      if (handler.posts !== undefined) semPost(handler.posts)
    }
    return {
      kind: SignalDispatchKind.dispatched,
      handlersRun: pending ? 1 : 0,
      restart: handler.restart,
      endsDownload: false,
    }
  }

  const wasi = new Wasi({
    args: ["semaphore-worker"],
    env: {},
    fs: client,
    preopens: thread ? {} : { "/": "/" },
    namespaces: { env: { memory } },
    park: parkWord,
    stdout() {},
    stderr() {},
    sleep() {},
    interruptPending: () => Atomics.load(state, SemaphoreWorkerCell.SIGNAL) !== 0,
    parkIfJobStopped() {
      while (Atomics.load(state, SemaphoreWorkerCell.STOPPED) !== 0)
        Atomics.wait(state, SemaphoreWorkerCell.STOPPED, 1)
    },
    signalDispatcher: {
      hasDispatcher: true,
      endRequestPending: false,
      deliveryHinted: false,
      dispatchPendingSignals,
      dispatchAfterEffect() {},
    },
  })
  installLibcProfile(wasi)
  const module = guestModule("runtime_fs", [
    { name: "sem_attach", parameters: ["i32", "i32"] },
    { name: "sem_detach", parameters: ["i32"] },
    { name: "sem_wait", parameters: ["i32", "i32", "i64"] },
    { name: "sem_post", parameters: ["i32"] },
    { name: "sem_getvalue", parameters: ["i32", "i32"] },
  ])
  const instance = new WebAssembly.Instance(module, wasi.imports(module))
  wasi.start(instance)
  const semAttach = guestFunction(instance, "sem_attach")
  const semDetach = guestFunction(instance, "sem_detach")
  const semWait = guestFunction(instance, "sem_wait")
  const semPost = guestFunction(instance, "sem_post")
  const semGetvalue = guestFunction(instance, "sem_getvalue")

  /** Open `path` as a file with every right, or as a directory that only reads. */
  function open(path: string, directory = false): number {
    const resolved = client.resolve(client.preopen("/"), path, true, true)
    if (typeof resolved === "number" || resolved.node === undefined)
      throw new Error(`cannot open ${path}`)
    client.retain(resolved.node)
    const kind = directory ? NodeKinds.DIRECTORY : NodeKinds.FILE
    const resource = { kind, handle: resolved.node, append: false, fdflags: 0 }
    const rights = directory ? RIGHT_FD_READ : RIGHTS_ALL
    return wasi.descriptors.open(resource, rights, 0n, () => releaseOriginOfd(client, resource))
  }

  /** The errno, and the word a successful call wrote. */
  function outcome(errno: number, out: number) {
    return errno ? { errno } : { errno, value: new DataView(memory.buffer).getUint32(out, true) }
  }

  function wait(command: Extract<SemaphoreCommand, { op: "wait" }>): number {
    handler = command.handler
    const deadline = nowNs(CLOCK_REALTIME) + BigInt(command.timeoutMs ?? 0) * NS_PER_MS
    try {
      return semWait(command.id, command.mode, deadline)
    } finally {
      handler = undefined
    }
  }

  function takeMany(id: number, times: number): number {
    for (let taken = 0; taken < times; taken++) {
      const errno = semWait(id, SemWaitMode.WAIT, 0n)
      if (errno) return errno
    }
    return 0
  }

  function postMany(id: number, times: number): number {
    for (let posted = 0; posted < times; posted++) {
      const errno = semPost(id)
      if (errno) return errno
    }
    return 0
  }

  function alternate({ take, give, times }: Extract<SemaphoreCommand, { op: "alternate" }>) {
    for (let round = 0; round < times; round++) {
      const errno = takeMany(take, 1) || semPost(give)
      if (errno) return errno
    }
    return 0
  }

  return (command: SemaphoreCommand): unknown => {
    switch (command.op) {
      case "open":
        return open(command.path, command.directory)
      case "attach":
        return outcome(semAttach(command.fd, command.out ?? OUT), command.out ?? OUT)
      case "detach":
        return semDetach(command.id)
      case "post":
        return semPost(command.id)
      case "value":
        return outcome(semGetvalue(command.id, command.out ?? OUT), command.out ?? OUT)
      case "wait":
        return wait(command)
      case "takeMany":
        return takeMany(command.id, command.times)
      case "postMany":
        return postMany(command.id, command.times)
      case "alternate":
        return alternate(command)
    }
  }
}

let run: ReturnType<typeof createGuest> | undefined

self.onmessage = ({ data }: MessageEvent) => {
  if (!run) {
    run = createGuest(data as SemaphoreWorkerInit)
    self.postMessage({ ready: true })
    return
  }
  try {
    self.postMessage({ value: run(data as SemaphoreCommand) })
  } catch (error) {
    self.postMessage({ error: String(error) })
  }
}
