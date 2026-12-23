/**
 * A second thread for the programs of `threaded.ts`, `threaded-browsers.ts` and `fuzz.ts`, which changes what their calls
 * read. The kernel refuses such programs from outside today. Here they are let in, so that this is harmless before it is allowed.
 */
import { rewriteInterruptsOwned } from "../../packages/waffle/interrupt/rewriter-internal.ts"
import { sh } from "../combined/driver.ts"
import type { Host, HostOptions } from "../combined/host.ts"
import { NONE, ROOT_UID } from "../combined/kernel/layout.ts"
import { prepare } from "../combined/prepare.ts"
import { type Compiled, guests } from "../../packages/waffle/kernel/worker/program.ts"
import { ChangingGuest, ToldGuest } from "./changing.ts"
import { Random, type Words, wordsOf } from "./fuzz-program.ts"
import { build, call, constant, DROP } from "./module.ts"
import { type Orders, Shared } from "./shared-orders.ts"
import { PIPE, READ, WRITE } from "./threaded-calls.ts"

export enum Second {
  /** It is always fast enough: a word may change as soon as a call has read it. */
  AFTER_READS = "reads",
  /** A Worker that writes all the time. */
  WORKER = "worker",
}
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
const SECRET = "<not yours> "
const SECRET_BYTES = 2040
const SECRET_PATH = "/neighbour/secret"
const [ENDS, PIECES, INTO, OUT, TEXT, ROOM] = [0, 16, 32, 48, 64, 8192]
/** Writes the secret to a pipe of its own, in two pieces, and reads it again. */
function keeper(): Uint8Array<ArrayBuffer> {
  const load = (at: number): number[] => constant(at).concat(0x28, 2, 0)
  const text = new Uint8Array(SECRET_BYTES * 2).map((_, i) => SECRET.charCodeAt(i % SECRET.length))
  const words = (...values: number[]): Uint8Array => new Uint8Array(Uint32Array.from(values).buffer)
  return build({
    imports: [PIPE, WRITE, READ],
    functions: [{ export: "_start", code: constant(ENDS).concat(constant(0), call(0), DROP, load(ENDS + 4), constant(PIECES), constant(2), constant(OUT), call(1), DROP, load(ENDS), constant(INTO), constant(1), constant(OUT), call(2), DROP) }],
    data: [{ at: PIECES, bytes: words(TEXT, SECRET_BYTES, TEXT + SECRET_BYTES, SECRET_BYTES) }, { at: INTO, bytes: words(ROOM, SECRET_BYTES * 2) }, { at: TEXT, bytes: text }],
  })
}

type Compile = HostOptions["compile"]
export class SecondThread {
  private readonly memories = new Set<WebAssembly.Memory>()
  private readonly shared = new Int32Array(new SharedArrayBuffer(Shared.WORDS * Int32Array.BYTES_PER_ELEMENT))
  private readonly makeGuest = guests.make
  private latest: WebAssembly.Memory | undefined
  private worker: Worker | undefined

  /** `start` starts `second-thread-worker.ts`. */
  constructor(private readonly kind: Second, private readonly seed: number, private readonly start: () => Worker) {
    const change = changeWith(new Random(seed), wordsOf(seed))
    guests.make = () => {
      const guest = kind === Second.AFTER_READS ? new ChangingGuest(change) : new ToldGuest()
      guest.onShared = this.took
      return guest
    }
  }
  /** Compiles programs for a kernel. Those with a memory that threads share are let in. */
  admits(compile: Compile): Compile {
    return (id, source, checked, signal) => (id === NONE && isThreaded(source) ? letIn(source, checked) : compile(id, source, checked, signal))
  }
  /** A program has got this memory, which may have been another one's before. Only the last one changes. */
  private readonly took = (memory: WebAssembly.Memory): void => {
    this.memories.add(memory)
    if (this.kind !== Second.WORKER || memory === this.latest) return
    this.latest = memory
    this.worker?.terminate()
    this.worker = this.start()
    this.worker.postMessage({ memory, shared: this.shared, seed: this.seed } satisfies Orders)
  }
  /** The secret goes through every buffer of the kernel that is used again. */
  async keepSecret(host: Parameters<typeof sh>[0] & Pick<Host, "files">): Promise<void> {
    host.files.actFor(0, 0)
    await host.files.put(SECRET_PATH, keeper(), 0o700)
    const { status, err } = await sh(host, SECRET_PATH, { user: ROOT_UID })
    if (status !== 0) throw new Error(`the secret: status ${status}, ${err}`)
  }
  /** What the programs should not have, but do. `out` is what they printed. */
  leaked(out = ""): string[] {
    const text = new TextDecoder("latin1")
    const found = Array.from(this.memories).filter(({ buffer }) => text.decode(new Uint8Array(buffer).slice()).includes(SECRET)).map(() => "it has bytes of another program")
    return found.concat(out.includes(SECRET) ? ["it prints bytes of another program"] : [])
  }
  /** Whether there was a memory to change, and somebody who changed it. */
  get hasTried(): boolean {
    return this.memories.size > 0 && (this.kind !== Second.WORKER || Atomics.load(this.shared, Shared.PLACES) > 0)
  }
  end(): void {
    Atomics.store(this.shared, Shared.IS_OVER, 1)
    this.worker?.terminate()
    guests.make = this.makeGuest
  }
}
