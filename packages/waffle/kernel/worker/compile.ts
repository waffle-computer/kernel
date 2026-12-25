/**
 * What a program needs before it can run: prepared, and compiled. A second module, which its forked processes go on in,
 * follows when it first forks. The first and the third step always give the same result, so a build does them once, when
 * the programs are built. Only a program that somebody brings along is prepared here.
 *
 * Nobody vouches for such a program, which has the number `NONE`, whatever it says about itself. One that the page has a
 * receipt for has a number, see `late/vouched.ts`.
 */
import { ContinuationAbi } from "../../interrupt/continuation-abi.ts"
import { extractRewindMap } from "../../interrupt/rewind-map.ts"
import { type Admit, admitted } from "./admission.ts"
import { type FirstMemory, MAIN } from "./first-memory.ts"
import { fetchAny } from "../any-fetch.ts"
import { memoryOutside, NONE } from "../core.ts"
import { prepare, prepareCompanion, type Prepared } from "./prepare.ts"
import { type Compiled, type ForkParts, wantedBy } from "./program.ts"

export type Synthesize = (source: Uint8Array) => Uint8Array

/** What the kernel has to know about a packed program. It is the last section of its file, so a copy of the file still runs. */
export interface Packed {
  readonly id: string
  readonly first: Omit<FirstMemory, "bytes">
  readonly again: boolean
  readonly shared: boolean
  readonly long: boolean
  readonly fork: ForkParts | undefined
  /**
   * Names what the build made together: the program and its files of copies. Another program has other numbers for the
   * same functions, and another list puts other functions into each file.
   */
  readonly build: string
}
const SECTION = "waffle.start"
const LAST = `"waffle":"prepared"}`
export const isPacked = (source: Uint8Array): boolean =>
  new TextDecoder().decode(source.slice(-LAST.length)) === LAST
export const packedOf = (module: WebAssembly.Module): Packed =>
  JSON.parse(
    new TextDecoder().decode(WebAssembly.Module.customSections(module, SECTION)[0]),
  ) as Packed
/** The name and the content of that section. */
export const sectionOf = (packed: Packed): readonly [string, string] => [
  SECTION,
  `${JSON.stringify(packed).slice(0, -1)},${LAST}`,
]
/** A small second module is part of the packed program. A large one is a file of its own. */
export const FORK_SECTION = "waffle.fork"
/** The names of the files of copies: the usual ones or all, and the rest. */
export const forkFile = (id: string, file: number): string =>
  `${id}.${file === 0 ? "fork" : "fork-rest"}.wasm`
/** Where a file of a program is served. */
export type UrlOf = (file: string) => string
/** A program waits for this, and a connection that has died without a word would keep it for minutes. */
const FETCH_MS = 60_000
export const nameOfCopies = (module: WebAssembly.Module, file: number): string =>
  forkFile(packedOf(module).id, file)
/** For a program of the system. The build is in the address, so a cache keeps the files of two builds apart. */
export function copiesUrl(module: WebAssembly.Module, file: number, urlOf: UrlOf): string {
  const url = new URL(new Request(urlOf(nameOfCopies(module, file))).url)
  url.searchParams.set("build", packedOf(module).build)
  return url.href
}
/**
 * A cache can still have a wrong answer, from a server that didn't have the right file yet. So a second try goes past it.
 * `signal` comes when nobody waits any more.
 */
export async function fetchCopies(
  module: WebAssembly.Module,
  url: string,
  signal: AbortSignal,
): Promise<WebAssembly.Module> {
  const limit = AbortSignal.any([signal, AbortSignal.timeout(FETCH_MS)])
  const ask = async (cache: RequestCache): Promise<WebAssembly.Module> => {
    const response = await fetchAny(url, { signal: limit, cache })
    if (!response.ok) throw new Error(`${url} has the status ${response.status}`)
    const copies = await compileResponse(response)
    if (!isMadeFor(module, copies)) throw new Error(`${url} is from another build`)
    return copies
  }
  return ask("default").catch(() => ask("reload"))
}
/** Not every server that has a package's files knows their type, and a stream needs it. */
const compileResponse = async (response: Response): Promise<WebAssembly.Module> =>
  response.headers.get("Content-Type") === WASM_TYPE
    ? WebAssembly.compileStreaming(response)
    : WebAssembly.compile(await response.arrayBuffer())
const WASM_TYPE = "application/wasm"
/** Every file of copies says which build it is from. */
export const BUILD_SECTION = "waffle.build"
/** Whether the build made these copies together with this program. They fit too when they were made here. */
export function isMadeFor(module: WebAssembly.Module, companion: WebAssembly.Module): boolean {
  if (WebAssembly.Module.customSections(module, SECTION).length === 0) return true
  const [build] = WebAssembly.Module.customSections(companion, BUILD_SECTION)
  return new TextDecoder().decode(build) === packedOf(module).build
}
export const forkInside = (module: WebAssembly.Module): ArrayBuffer | undefined =>
  WebAssembly.Module.customSections(module, FORK_SECTION)[0]

/** For programs from outside. Each tool is loaded with the first program that needs it. */
export interface Admission {
  readonly admitter: () => Promise<Admit>
  /** The same in another Worker, which gets the bytes. */
  readonly away?:
    | ((
        source: Uint8Array<ArrayBuffer>,
        checked: boolean,
        signal?: AbortSignal,
      ) => Promise<Prepared>)
    | undefined
  /** Its memory is made before the instance, because a core in Wasm needs it too. */
  readonly outside?: boolean
}
/** Preparing so many bytes of code takes an engine about as long as a program's turn. */
const MOST_ADMITTED_HERE = 1 << 17
async function letIn(
  source: Uint8Array<ArrayBuffer>,
  { admitter, away }: Admission,
  checked: boolean,
  signal?: AbortSignal,
): Promise<Prepared> {
  return away && source.length > MOST_ADMITTED_HERE
    ? away(source, checked, signal)
    : admitted(source, await admitter(), checked)
}

export async function compile(
  id: number,
  source: Uint8Array<ArrayBuffer>,
  admission: Admission,
  checked = false,
  signal?: AbortSignal,
): Promise<Compiled> {
  const { outside } = admission
  if (id !== NONE && isPacked(source)) {
    const { bytes, memory } = shaped(source, outside)
    return { ...unpack(id, await WebAssembly.compile(bytes)), outside: memory }
  }
  const prepared =
    id === NONE ? await letIn(source, admission, checked, signal) : prepare(source, checked)
  const { bytes, memory } = shaped(prepared.bytes, outside)
  return {
    ...compiledFrom(id, await WebAssembly.compile(bytes), prepared, source),
    outside: memory,
  }
}
const shaped = (bytes: Uint8Array<ArrayBuffer>, outside = false) =>
  outside ? memoryOutside(bytes) : { bytes, memory: undefined }
/** The same without a turn of the event loop. */
export function compileNow(
  id: number,
  source: Uint8Array<ArrayBuffer>,
  admit: Admit | undefined,
  checked = false,
  outside = false,
): Compiled {
  if (id !== NONE && isPacked(source)) {
    const { bytes, memory } = shaped(source, outside)
    return { ...unpack(id, new WebAssembly.Module(bytes)), outside: memory }
  }
  if (id === NONE && !admit) throw new Error("nothing here can check a program from outside")
  const prepared = id === NONE ? admitted(source, admit!, checked) : prepare(source, checked)
  const { bytes, memory } = shaped(prepared.bytes, outside)
  return {
    ...compiledFrom(id, new WebAssembly.Module(bytes), prepared, source),
    outside: memory,
  }
}
function compiledFrom(
  id: number,
  module: WebAssembly.Module,
  { first, again, shared, long }: Prepared,
  source: Uint8Array<ArrayBuffer>,
): Compiled {
  const fork = forkPartsOf(module, source, id !== NONE)
  return { id, module, first, again, shared, long, fork }
}
function unpack(id: number, module: WebAssembly.Module): Compiled {
  const { first, again, shared, long, fork } = packedOf(module)
  return { id, module, first: { ...first, bytes: new Uint8Array(0) }, again, shared, long, fork }
}
/** Undefined for a program that never forks. */
export function forkPartsOf(
  module: WebAssembly.Module,
  source: Uint8Array<ArrayBuffer>,
  isTrusted = true,
): ForkParts | undefined {
  if (!wantedBy(module).some(({ name }) => name === ContinuationAbi.imports.fork_reserve))
    return undefined
  // The kernel calls functions of a program that forks, and believes what they answer.
  if (!isTrusted)
    throw new WebAssembly.CompileError("a program that nobody vouches for cannot fork")
  // To go on, a copy runs from the beginning and skips what is done. It would not skip this.
  if (WebAssembly.Module.exports(module).some(({ name }) => name === MAIN))
    throw new WebAssembly.CompileError("a program with a start function cannot fork")
  const map = extractRewindMap(source)
  const { getGlobals, setGlobals } = map.accessors[0]!
  return {
    files: 1,
    stackPointer: getGlobals.indexOf(map.savedGlobals[0]!.index),
    started: getGlobals.indexOf(map.startedGlobal!),
    setMode: setGlobals.indexOf(map.modeGlobal!),
  }
}
/** The bytes of the second module, for `bash` a tenth of a second of work. */
export const companionOf = (source: Uint8Array, synthesize: Synthesize): Uint8Array<ArrayBuffer> =>
  prepareCompanion(synthesize(source))
