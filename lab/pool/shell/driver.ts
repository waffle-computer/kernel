import { packStrings } from "../guest/args.ts"
import type { Program } from "../guest/worker-host.ts"
import { type Kernel, WaitFor } from "../kernel/kernel.ts"
import { FD_PREOPEN, FileKind, Job, NONE, P, PROC_BASE, WOULD_BLOCK } from "../kernel/layout.ts"

export interface Command {
  readonly argv: readonly string[]
  readonly env?: readonly string[]
  /** Runs it this many times and reports each time. */
  readonly times?: number
}
export interface Outcome {
  readonly output: string
  readonly status: number
  readonly ms: number[]
  readonly audit: string[]
  readonly counts: ReturnType<Kernel["counts"]>
}
const ENV = ["PATH=/usr/bin:/bin", "TERM=xterm", "HOME=/home"]
const SPINS = 2000
const CHUNK = 65536

export class Driver {
  private readonly slot: number
  private readonly root: number
  private readonly input: number
  private readonly buffer = new Uint8Array(CHUNK)
  private readonly result = new Int32Array(2)

  constructor(
    private readonly kernel: Kernel,
    private readonly programs: readonly Program[],
  ) {
    this.slot = kernel.createHost(kernel.worker)
    this.input = kernel.open(this.slot, FileKind.Null, 0)
    this.root = kernel.open(this.slot, FileKind.Directory, 0, FD_PREOPEN)
  }

  private wait(attempt: () => number): number {
    for (;;) {
      const result = attempt()
      if (result !== WOULD_BLOCK) return result
      this.kernel.park(this.slot, SPINS)
    }
  }

  private once(argv: readonly string[], env: readonly string[]): { output: Uint8Array[]; status: number } {
    const { kernel, slot } = this
    const module = this.programs.findIndex(({ name }) => name === argv[0])
    if (module < 0) throw new Error(`no program ${argv[0]}`)
    const pipe = kernel.pipe(slot, true)
    if (typeof pipe === "number") throw new Error(`no pipe: ${pipe}`)
    const record = packStrings(argv, env)
    const block = kernel.reserve(slot, record.length)
    if (block === NONE) throw new Error("no block")
    kernel.data(block, record.length).set(record)
    const job = { kind: Job.Exec, module, block, value: 0, bytes: record.length, arena: 0, from: 0 }
    const pid = kernel.spawn(slot, [this.input, pipe[1], pipe[1], this.root], job)
    if (pid < 0) throw new Error(`spawn: ${pid}`)
    kernel.close(slot, pipe[1])
    const output: Uint8Array[] = []
    const file = kernel.file(slot, pipe[0])
    for (;;) {
      const count = this.wait(() => kernel.readPipe(slot, file, this.buffer, 0, CHUNK))
      if (count <= 0) break
      output.push(this.buffer.slice(0, count))
    }
    kernel.close(slot, pipe[0])
    this.wait(() => kernel.wait(slot, WaitFor.Pid, pid, true, this.result))
    return { output, status: this.result[1]! }
  }

  run({ argv, env = [], times = 1 }: Command): Outcome {
    const ms: number[] = []
    let last: ReturnType<Driver["once"]> | undefined
    for (let i = 0; i < times; i++) {
      const start = performance.now()
      last = this.once(argv, ENV.concat(env))
      ms.push(performance.now() - start)
    }
    const text = new TextDecoder().decode(new Uint8Array(last!.output.flatMap((part) => Array.from(part))))
    return { output: text, status: last!.status, ms, audit: this.kernel.auditNow(), counts: this.kernel.counts() }
  }
}

export const hostRow = (slot: number) => PROC_BASE + slot * P.WORDS
