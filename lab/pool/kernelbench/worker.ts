import { Kernel } from "../kernel/kernel.ts"
import { FileKind, KERNEL_BYTES } from "../kernel/layout.ts"

const ROW_WORDS = [96, 16, 8, 8]
const WORDS_CHANGED = 6

function batch(name: string, count: number, run: () => void) {
  for (let i = 0; i < count / 2; i++) run()
  const rounds: number[] = []
  for (let round = 0; round < 15; round++) {
    const start = performance.now()
    for (let i = 0; i < count; i++) run()
    rounds.push(((performance.now() - start) * 1e6) / count)
  }
  rounds.sort((a, b) => a - b)
  return { name, count: count * 15, p50ns: Math.round(rounds[7]!), p95ns: Math.round(rounds[14]!) }
}

function operations(kernel: Kernel, label: string) {
  const slot = kernel.createHost(1)
  const made = kernel.pipe(slot, false) as readonly [number, number]
  const input = kernel.file(slot, made[0])
  const output = kernel.file(slot, made[1])
  const nothing = kernel.open(slot, FileKind.Null, 0)
  const small = new Uint8Array(64)
  const large = new Uint8Array(32768)
  const out = new Int32Array(2)
  return [
    batch(`${label}: dup and close`, 2000, () => void kernel.close(slot, kernel.dup(slot, nothing, 0, false, false))),
    batch(`${label}: write and read 64 bytes`, 2000, () => {
      kernel.writePipe(slot, output, small, 0, 64)
      kernel.readPipe(slot, input, small, 0, 64)
    }),
    batch(`${label}: write and read 32 KiB`, 500, () => {
      kernel.writePipe(slot, output, large, 0, 32768)
      kernel.readPipe(slot, input, large, 0, 32768)
    }),
    batch(`${label}: fork row, end, wait (3 descriptors)`, 500, () => {
      kernel.end(kernel.fork(slot), 0)
      kernel.wait(slot, 0, true, out)
    }),
  ]
}

/** The same six changed words, kept safe in two ways. */
function safety() {
  const shared = new Int32Array(new SharedArrayBuffer(65536))
  const undo = () => {
    for (let i = 0; i < WORDS_CHANGED; i++) {
      const at = 1000 + i * 37
      shared[1 + i * 2] = at
      shared[2 + i * 2] = shared[at]!
      shared[0] = i + 1
      shared[at] = i
    }
    Atomics.store(shared, 0, 0)
  }
  let generation = 0
  const copy = () => {
    let from = 4096
    for (const words of ROW_WORDS) {
      const active = generation & 1
      shared.copyWithin(from + (1 - active) * words, from + active * words, from + active * words + words)
      shared[from + (1 - active) * words] = generation + 1
      from += 256
    }
    generation++
    Atomics.store(shared, 1, generation)
  }
  const plain = () => {
    for (let i = 0; i < WORDS_CHANGED; i++) shared[1000 + i * 37] = i
  }
  return [
    batch("six words, no protection", 20000, plain),
    batch("six words, undo record", 20000, undo),
    batch("six words in four rows, copy and switch", 20000, copy),
  ]
}

/** Runs out of stack at every possible place around and inside kernel calls. */
function overflow(module: WebAssembly.Module) {
  const kernel = new Kernel(new SharedArrayBuffer(KERNEL_BYTES), 1)
  const slot = kernel.createHost(1)
  const nothing = kernel.open(slot, FileKind.Null, 0)
  let calls = 0
  let kind = 0
  const call = () => {
    calls++
    if (kind % 3 === 0) kernel.close(slot, kernel.dup(slot, nothing, 0, false, false))
    if (kind % 3 === 1) {
      const pipe = kernel.pipe(slot, false) as readonly [number, number]
      kernel.close(slot, pipe[0])
      kernel.close(slot, pipe[1])
    }
    if (kind % 3 === 2) kernel.end(kernel.fork(slot), 0)
  }
  const { down } = new WebAssembly.Instance(module, { env: { call } }).exports as { down: (a: bigint, b: bigint, c: bigint, d: bigint) => void }
  const errors = new Set<string>()
  const wrong: string[] = []
  let heldAfter = 0
  for (; kind < 60; kind++) {
    // A different starting depth each time moves the point where the stack ends.
    const deep = (left: number): void => (left > 0 ? deep(left - 1) : down(1n, 2n, 3n, 4n))
    try {
      deep(kind)
    } catch (error) {
      errors.add(String(error).slice(0, 60))
    }
    if (kernel.words[0]) heldAfter++
    const row = kernel.fork(slot)
    if (row >= 0) kernel.end(row, 0)
    wrong.push(...kernel.audit().filter((line) => !line.startsWith("file")))
    for (let fd = 0; fd < 64; fd++) if (fd !== nothing) kernel.close(slot, fd)
    wrong.push(...kernel.audit())
  }
  return { overflows: 60, calls, errors: Array.from(errors), lockStillHeldAfter: heldAfter, wrong: wrong.slice(0, 5) }
}

function compile(files: Record<string, ArrayBuffer>) {
  return Object.entries(files).map(([name, bytes]) => {
    const times: number[] = []
    for (let i = 0; i < 5; i++) {
      const start = performance.now()
      void new WebAssembly.Module(bytes)
      times.push(performance.now() - start)
    }
    return { name, KiB: Math.round(bytes.byteLength / 1024), compileMs: Number(times.toSorted((a, b) => a - b)[2]!.toFixed(2)) }
  })
}

export interface Contention {
  readonly shared: SharedArrayBuffer
  readonly worker: number
  readonly gate: SharedArrayBuffer
  readonly ms: number
}
function contend({ shared, worker, gate, ms }: Contention): number {
  const kernel = new Kernel(shared, worker)
  const slot = kernel.createHost(worker)
  const made = kernel.pipe(slot, false) as readonly [number, number]
  const [input, output] = [kernel.file(slot, made[0]), kernel.file(slot, made[1])]
  const data = new Uint8Array(4096)
  const go = new Int32Array(gate)
  self.postMessage("up")
  Atomics.wait(go, 0, 0)
  const end = performance.now() + ms
  let count = 0
  while (performance.now() < end)
    for (let i = 0; i < 20; i++) {
      kernel.writePipe(slot, output, data, 0, 4096)
      kernel.readPipe(slot, input, data, 0, 4096)
      count++
    }
  return count / ms
}

if (typeof document === "undefined")
  self.onmessage = ({ data }: MessageEvent) => {
    if (data.contention) return self.postMessage(contend(data.contention))
    const journaled = new Kernel(new SharedArrayBuffer(KERNEL_BYTES), 1)
    const bare = new Kernel(new SharedArrayBuffer(KERNEL_BYTES), 1)
    bare.journaled = false
    const result = {
      operations: operations(journaled, "with undo").concat(operations(bare, "without undo")),
      safety: safety(),
      overflow: overflow(data.recurse),
      compile: compile(data.files),
    }
    self.postMessage(result)
  }
