import { packStrings } from "../guest/args.ts"
import type { Program } from "../guest/worker-host.ts"
import { type Kernel, WaitFor } from "../kernel/kernel.ts"
import { FD_PREOPEN, FileKind, Job, NONE, P, PROC_BASE, WOULD_BLOCK } from "../kernel/layout.ts"

export interface Command {
  readonly argv: readonly string[]
  readonly env?: readonly string[]
  /** Runs it this many times and reports each time. */
  readonly times?: number
  /** Instead: starts it once and writes it this line `times` times, with a pause before each. */
  readonly typed?: { readonly line: string; readonly answer: number; readonly gapMs: number }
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
    const { pid, from } = this.begin(argv, env, this.input)
    return this.finish(pid, from, [])
  }

  /** Starts a program. Its output comes through the descriptor `from`. */
  private begin(argv: readonly string[], env: readonly string[], input: number): { pid: number; from: number } {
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
    const pid = kernel.spawn(slot, [input, pipe[1], pipe[1], this.root], job)
    if (pid < 0) throw new Error(`spawn: ${pid}`)
    kernel.close(slot, pipe[1])
    return { pid, from: pipe[0] }
  }

  private read(from: number): Uint8Array | undefined {
    const { kernel, slot } = this
    const count = this.wait(() => kernel.readPipe(slot, kernel.file(slot, from), this.buffer, 0, CHUNK))
    return count > 0 ? this.buffer.slice(0, count) : undefined
  }

  private finish(pid: number, from: number, output: Uint8Array[]): { output: Uint8Array[]; status: number } {
    const { kernel, slot } = this
    for (let part = this.read(from); part; part = this.read(from)) output.push(part)
    kernel.close(slot, from)
    this.wait(() => kernel.wait(slot, WaitFor.Pid, pid, true, this.result))
    return { output, status: this.result[1]! }
  }

  /** Times each line from the write until its whole answer was read. */
  private type(argv: readonly string[], { line, answer, gapMs }: NonNullable<Command["typed"]>, times: number, ms: number[]) {
    const { kernel, slot } = this
    const pipe = kernel.pipe(slot, true)
    if (typeof pipe === "number") throw new Error(`no pipe: ${pipe}`)
    const { pid, from } = this.begin(argv, ENV, pipe[0])
    kernel.close(slot, pipe[0])
    const bytes = new TextEncoder().encode(line)
    const never = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
    const output: Uint8Array[] = []
    for (let i = 0; i < times; i++) {
      Atomics.wait(never, 0, 0, gapMs)
      const start = performance.now()
      this.wait(() => kernel.writePipe(slot, kernel.file(slot, pipe[1]), bytes, 0, bytes.length))
      for (let got = 0; got < answer; ) {
        const part = this.read(from)
        if (!part) throw new Error("the shell ended")
        output.push(part)
        got += part.length
      }
      ms.push(performance.now() - start)
    }
    kernel.close(slot, pipe[1])
    return this.finish(pid, from, output)
  }

  run({ argv, env = [], times = 1, typed }: Command): Outcome {
    const ms: number[] = []
    let last: ReturnType<Driver["once"]> | undefined
    if (typed) last = this.type(argv, typed, times, ms)
    for (let i = 0; i < times && !typed; i++) {
      const start = performance.now()
      last = this.once(argv, ENV.concat(env))
      ms.push(performance.now() - start)
    }
    const text = new TextDecoder().decode(new Uint8Array(last!.output.flatMap((part) => Array.from(part))))
    return { output: text, status: last!.status, ms, audit: this.kernel.auditNow(), counts: this.kernel.counts() }
  }
}

export const hostRow = (slot: number) => PROC_BASE + slot * P.WORDS
