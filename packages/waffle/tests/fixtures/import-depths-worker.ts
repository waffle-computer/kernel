import type { ObservedPreview1Bootstrap } from "../../browser/operations/protocol.js"
import {
  bootstrap,
  preview1Executor,
  type RuntimeWorkerHost,
  type RuntimeWorkerRequest,
  type WorkerExecutor,
} from "../../browser/worker.js"
import { GuestExit } from "../../core/control/guest-exit.js"
import { WasmImportModule } from "../../memory/wasm-format.js"
import {
  DepthMemory,
  FILE_NAME,
  MISSING_PATH,
  depthCalls,
  type DepthDescriptors,
  type DepthReport,
} from "./import-depths-calls.js"
import { MOST_FREE_FRAMES, overflows } from "./stack-depths.js"

// A guest Worker that calls one of its real imports with every amount of stack left. The guest is
// never told to leave, so each depth is judged on its own.

type Import = (...args: readonly (number | bigint)[]) => number

const page = globalThis as unknown as RuntimeWorkerHost & {
  onmessage: (event: MessageEvent<RuntimeWorkerRequest | ObservedPreview1Bootstrap>) => void
}
const O_NONBLOCK = 4
/** Calls that came back in a row before the stack counts as deep enough for this import. */
const ENOUGH = 8
const CHANNEL_ARGUMENT = 1
const CALL_ARGUMENT = 2
const START_ARGUMENT = 3

GuestExit.prototype.enter = () => {}
GuestExit.prototype.leave = (error) => error

class Depths {
  /** The last overflow, with which the process ends as it would have without this fixture. */
  overflow: { readonly error: unknown } | undefined
  readonly #view: DataView
  readonly #open: DepthDescriptors

  constructor(
    private readonly imports: WebAssembly.Imports,
    memory: WebAssembly.Memory,
  ) {
    this.#view = new DataView(memory.buffer)
    const bytes = new Uint8Array(memory.buffer)
    bytes.set(new TextEncoder().encode(MISSING_PATH), DepthMemory.MISSING)
    bytes.set(new TextEncoder().encode(FILE_NAME), DepthMemory.NAME)
    this.#view.setUint32(DepthMemory.IOVEC, DepthMemory.BUFFER, true)
    this.#view.setUint32(DepthMemory.IOVEC + 4, DepthMemory.BUFFER_BYTES, true)
    const pipe2 = this.#import(WasmImportModule.RuntimeProc, "pipe2")
    pipe2(DepthMemory.FIRST_PIPE, O_NONBLOCK)
    pipe2(DepthMemory.EMPTY_PIPE, O_NONBLOCK)
    this.#open = {
      pipeWriter: this.#view.getUint32(DepthMemory.FIRST_PIPE + 4, true),
      emptyReader: this.#view.getUint32(DepthMemory.EMPTY_PIPE, true),
    }
  }

  #import(module: string, name: string): Import {
    const found = this.imports[module]?.[name]
    if (typeof found !== "function") throw new Error(`missing import ${module}.${name}`)
    return found as Import
  }

  #closeOpened(count: number): void {
    const close = this.#import(WasmImportModule.WasiPreview1, "fd_close")
    for (let index = 0; index < count; index++)
      close(this.#view.getUint32(DepthMemory.OPENED + index * 4, true))
  }

  report(index: number, start: number): DepthReport {
    const { module, name, args, opens = 0 } = depthCalls[index]!
    const call = this.#import(module, name)
    const values = args(this.#open)
    const usual = call(...values)
    if (usual === 0) this.#closeOpened(opens)
    const wrong: { free: number; answer: string }[] = []
    let ended = 0
    let returned = 0
    let inARow = 0
    let last: unknown
    for (let free = start; free < MOST_FREE_FRAMES && inARow < ENOUGH; free++) {
      let answer: number | undefined
      let thrown: unknown
      const out = overflows(free, () => {
        try {
          answer = call(...values)
        } catch (error) {
          thrown = error
          this.overflow = { error }
          throw error
        }
      })
      if (out) {
        ended++
        inARow = 0
        // A lane that an overflow cut off gives every later request that same error.
        if (thrown !== undefined && thrown === last)
          return { call: index, ended, returned, wrong, next: free }
        last = thrown
        continue
      }
      returned++
      inARow++
      if (answer !== usual) wrong.push({ free, answer: String(answer) })
      else if (usual === 0) this.#closeOpened(opens)
    }
    return { call: index, ended, returned, wrong }
  }
}

function depthsExecutor(): WorkerExecutor {
  let imports: WebAssembly.Imports = {}
  return {
    ...preview1Executor,
    imports(linked) {
      imports = linked
    },
    run({ request, instance }) {
      const { args } = request
      const depths = new Depths(imports, instance.exports.memory as WebAssembly.Memory)
      const report = depths.report(Number(args[CALL_ARGUMENT]), Number(args[START_ARGUMENT]))
      const channel = new BroadcastChannel(args[CHANNEL_ARGUMENT]!)
      channel.postMessage(report)
      channel.close()
      if (depths.overflow) throw depths.overflow.error
      return 0
    },
  }
}

page.onmessage = ({ data }) => {
  const request = Array.isArray(data) ? data[0] : data
  bootstrap(request, depthsExecutor(), page).catch((error: unknown) => {
    queueMicrotask(() => {
      throw error
    })
  })
}
