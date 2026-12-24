/** Programs that were prepared ahead of time: fetched and compiled when somebody wants them, and never read by our code. */
import { type Admission, compile, fetchCopies, forkFile, forkInside, packedOf } from "./compile.ts"
import { type Files, type Kernel, NONE, type Task } from "../core.ts"
import type { HostOptions } from "./options.ts"
import type { Compiled, Program } from "./program.ts"
import { SuspendHost } from "./suspend-host.ts"
import { SystemImage } from "../late/system-image.ts"
import { imageOf, type PackedProgram } from "./programs.ts"

/** What `exec` looks at to see that a file is a program. */
const HEADER = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0])
const HTTP_OK = 200
/** Where a file of a program is served. */
export type UrlOf = (file: string) => string

/** One that this Worker waits for. */
export type WaitingRequest = Pick<
  XMLHttpRequest,
  "open" | "send" | "status" | "response" | "responseType"
>

/** The programs with their bytes, which only a program that reads one as a file needs. The Worker stops until they are here. */
class Contents extends SystemImage {
  private readonly loaded = new Map<number, Uint8Array>()
  constructor(
    programs: readonly PackedProgram[],
    private readonly urlOf: UrlOf,
    private readonly newRequest: () => WaitingRequest,
  ) {
    super(imageOf(programs))
  }
  override bytesOf(index: number): Uint8Array {
    const known = this.loaded.get(index)
    if (known) return known
    const bytes = this.fetchNow(this.entries[index]!.name)
    this.loaded.set(index, bytes)
    return bytes
  }
  /** When it fails, it throws what `fetch` would, so that nobody has to tell the two apart. */
  private fetchNow(name: string): Uint8Array {
    const request = this.newRequest()
    request.open("GET", this.urlOf(`${name}.wasm`), false)
    request.responseType = "arraybuffer"
    try {
      request.send()
    } catch (cause) {
      throw new TypeError(`GET ${name}`, { cause })
    }
    if (request.status !== HTTP_OK) throw new TypeError(`GET ${name}: ${request.status}`)
    return new Uint8Array(request.response as ArrayBuffer)
  }
}
/** The programs as `exec` sees them. Their bytes stay with the engine. */
class Headers extends SystemImage {
  constructor(private readonly contents: Contents) {
    super({ entries: contents.entries, bytes: new SharedArrayBuffer(0) })
  }
  override bytesOf(): Uint8Array {
    return HEADER
  }
  /** Whether a file is a copy of a program shows only in all of its bytes. */
  override indexOf(bytes: Uint8Array): number {
    return this.contents.indexOf(bytes)
  }
}

export class StartHost extends SuspendHost {
  private readonly modules: Modules
  constructor(
    kernel: Kernel,
    files: Files,
    programs: readonly PackedProgram[],
    urlOf: UrlOf,
    options: Omit<HostOptions, "compile" | "companion">,
    newRequest = (): WaitingRequest => new XMLHttpRequest(),
  ) {
    const modules = new Modules(programs, urlOf)
    const contents = new Contents(programs, urlOf, newRequest)
    super(kernel, files, new Headers(contents), {
      ...options,
      compile: (id, source, checked) =>
        id === NONE ? compileOther(source, checked) : modules.get(id),
      companion: (_, module, file, signal) => copiesFor(module, file, urlOf, signal),
    })
    Object.assign(this.calls, { image: contents })
    this.modules = modules
  }

  /** The page is compiling this program, so nobody here fetches it. Answers where to put it. */
  expect(id: number): (module: WebAssembly.Module) => void {
    return this.modules.expect(id)
  }
  /** They come over the network, so never while this Worker waits, however few bytes stand for them here. */
  protected override await(p: Task, program: Program, bytes: () => Uint8Array): number {
    if (program.id === NONE) return super.await(p, program, bytes)
    this.load(program, HEADER)
    return this.waitFor(p, program)
  }
  override async preload(name: string): Promise<void> {
    const id = this.image.entries.findIndex((entry) => entry.name === name)
    this.compiled(this.programOf(id), await this.modules.get(id))
  }
}
/** What a forked process of a program goes on in: a part of its file, or a file of its own. */
async function copiesFor(
  module: WebAssembly.Module,
  file: number,
  urlOf: UrlOf,
  signal: AbortSignal,
): Promise<WebAssembly.Module> {
  const inside = forkInside(module)
  return inside
    ? WebAssembly.compile(inside)
    : fetchCopies(urlOf(forkFile(packedOf(module).id, file)), signal)
}
/** A program that a user made or brought along. What it needs comes with the first of them. */
async function compileOther(
  source: Uint8Array<ArrayBuffer>,
  checked: boolean | undefined,
): Promise<Compiled> {
  const { admission }: { admission: Admission } = await import("./admission-office.ts")
  return compile(NONE, source, admission, checked)
}

/** One request for each program, however many wait for it. */
class Modules {
  private readonly coming = new Map<number, Promise<Compiled>>()
  constructor(
    private readonly programs: readonly PackedProgram[],
    private readonly urlOf: UrlOf,
  ) {}
  /** One that failed is forgotten, so that whoever asks next tries again. */
  get(id: number): Promise<Compiled> {
    const known = this.coming.get(id)
    if (known) return known
    const coming = this.fetch(id)
    this.coming.set(id, coming)
    coming.catch(() => this.coming.delete(id))
    return coming
  }
  expect(id: number): (module: WebAssembly.Module) => void {
    const { promise, resolve } = Promise.withResolvers<WebAssembly.Module>()
    this.coming.set(
      id,
      promise.then((module) => unpacked(id, module)),
    )
    return resolve
  }
  private async fetch(id: number): Promise<Compiled> {
    return unpacked(
      id,
      await WebAssembly.compileStreaming(fetch(this.urlOf(`${this.programs[id]!.id}.wasm`))),
    )
  }
}
/** Its first instance shows which bytes a new one has. */
function unpacked(id: number, module: WebAssembly.Module): Compiled {
  const { first, again, shared, long, fork } = packedOf(module)
  return { id, module, first: { ...first, bytes: new Uint8Array(0) }, again, shared, long, fork }
}
