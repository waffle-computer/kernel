/**
 * A second thread for the programs of `threaded.ts` and `fuzz.ts`, which changes what their calls read. The kernel refuses
 * such programs from outside today. Here they are let in, so that this is harmless before it is allowed.
 */
import { rewriteInterruptsOwned } from "../../packages/waffle/interrupt/rewriter-internal.ts"
import { compile } from "../combined/compile.ts"
import { sh } from "../combined/driver.ts"
import type { HostOptions } from "../combined/host.ts"
import { NONE } from "../combined/kernel/layout.ts"
import { prepare } from "../combined/prepare.ts"
import { type Compiled, guests } from "../../packages/waffle/kernel/worker/program.ts"
import { ChangingGuest } from "./changing.ts"
import { Random, type Words, wordsOf } from "./fuzz-program.ts"
import { build, call, constant, DROP } from "./module.ts"
import { type Neighbourhood, OWNER } from "./neighbour.ts"
import { PIPE, READ, WRITE } from "./threaded-calls.ts"

export enum Second {
  /** It is always fast enough: a word may change as soon as a call has read it. */
  AFTER_READS = "reads",
  /** A Worker that writes all the time. */
  WORKER = "worker",
}
/** What the Worker gets, and the word that ends it. */
export interface Orders { readonly memory: WebAssembly.Memory; readonly over: Int32Array<SharedArrayBuffer>; readonly seed: number }

const LETTERS = Array.from("//..ab\0l%", (letter) => letter.charCodeAt(0))
const KEPT_PERCENT = 50
function changeWith(random: Random, { bytes, next }: Words) {
  return (own: Uint8Array, at: number, length: number): void => {
    if (random.chance(KEPT_PERCENT)) return
    if (length < 4) {
      own[at] = random.chance(50) ? random.of(LETTERS) : bytes[at] ?? 0
      return
    }
    const value = next()
    for (let i = 0; i < 4; i++) own[at + i] = value >>> (i * 8)
  }
}

const isThreaded = (source: Uint8Array<ArrayBuffer>): boolean =>
  WebAssembly.validate(source) && WebAssembly.Module.imports(new WebAssembly.Module(source)).some(({ kind }) => kind === "memory")
async function letIn(source: Uint8Array<ArrayBuffer>, checked?: boolean): Promise<Compiled> {
  const { bytes, first, again, shared, long } = prepare(rewriteInterruptsOwned(source), checked)
  return { id: NONE, module: await WebAssembly.compile(bytes), first, again, shared, long, fork: undefined }
}

/** Bytes that nobody but the owner of the neighbour's files may see. */
const SECRET = Uint8Array.from("<not yours> ", (letter) => letter.charCodeAt(0))
const SECRET_BYTES = 2040
const SECRET_PATH = "/neighbour/secret"
const [ENDS, PIECES, INTO, OUT, TEXT, ROOM] = [0, 16, 32, 48, 64, 8192]
/** Writes the secret to a pipe of its own, in two pieces, and reads it again. */
function keeper(): Uint8Array<ArrayBuffer> {
  const load = (at: number): number[] => constant(at).concat(0x28, 2, 0)
  const text = new Uint8Array(SECRET_BYTES * 2).map((_, i) => SECRET[i % SECRET.length]!)
  const words = (...values: number[]): Uint8Array => new Uint8Array(Uint32Array.from(values).buffer)
  return build({
    imports: [PIPE, WRITE, READ],
    functions: [{ export: "_start", code: constant(ENDS).concat(constant(0), call(0), DROP, load(ENDS + 4), constant(PIECES), constant(2), constant(OUT), call(1), DROP, load(ENDS), constant(INTO), constant(1), constant(OUT), call(2), DROP) }],
    data: [{ at: PIECES, bytes: words(TEXT, SECRET_BYTES, TEXT + SECRET_BYTES, SECRET_BYTES) }, { at: INTO, bytes: words(ROOM, SECRET_BYTES * 2) }, { at: TEXT, bytes: text }],
  })
}

export class SecondThread {
  private readonly memories: WebAssembly.Memory[] = []
  private readonly over = new Int32Array(new SharedArrayBuffer(4))
  private readonly workers: Worker[] = []
  private readonly random: Random

  constructor(private readonly kind: Second, private readonly seed: number) {
    this.random = new Random(seed)
    if (kind !== Second.AFTER_READS) return
    const change = changeWith(this.random, wordsOf(seed))
    guests.make = () => new ChangingGuest(change)
  }
  /** For the kernel. */
  readonly options: Partial<HostOptions> = {
    compile: (id, source, checked, signal) => (id === NONE && isThreaded(source) ? letIn(source, checked) : compile(id, source, { admitter: async () => rewriteInterruptsOwned }, checked, signal)),
    shareMemory: ({ memory }) => {
      this.memories.push(memory)
      if (this.kind !== Second.WORKER) return
      const worker = new Worker(new URL("./second-thread-worker.ts", import.meta.url))
      worker.postMessage({ memory, over: this.over, seed: this.seed } satisfies Orders)
      this.workers.push(worker)
    },
  }
  /** The secret goes through every buffer of the kernel that is used again. */
  async keepSecret(n: Neighbourhood): Promise<void> {
    n.host.files.actFor(0, 0)
    await n.host.files.put(SECRET_PATH, keeper(), 0o700)
    const { status, err } = await sh(n.host, SECRET_PATH, OWNER)
    if (status !== 0) throw new Error(`the secret: status ${status}, ${err}`)
  }
  /** What the programs should not have, but do. `out` is what they printed. */
  leaked(out = ""): string[] {
    const found = this.memories.filter(({ buffer }) => Buffer.from(new Uint8Array(buffer).slice()).includes(SECRET)).map(() => "it has bytes of another program")
    return found.concat(out.includes(new TextDecoder().decode(SECRET)) ? ["it prints bytes of another program"] : [])
  }
  /** How many memories there were to change. Without one, nothing was tried. */
  get count(): number {
    return this.memories.length
  }
  end(): void {
    Atomics.store(this.over, 0, 1)
    for (const worker of this.workers) worker.terminate()
  }
}
