/** What the tests of installed programs share: a runtime with nothing in it, and packages whose loads they can count and hold. */
import { PathRows } from "../../../core/path-rows.ts"
import { versionOf } from "../../../../../kernel/worker/task/program-facts.ts"
import { LockKeeper } from "../../../lock-keeper.ts"
import { FileType } from "../../../../../kernel/tables/files.ts"
import { Head } from "../../../../../kernel/tables/store.ts"
import { InterruptProfile } from "../../../../../core/interrupt-profile.ts"
import {
  type PreparedReceipt,
  WAFFLIFY_REVISION,
} from "../../../../../core/wasi/prepared-receipt.ts"
import type { SystemImage } from "../../../../../kernel/late/system-image.ts"
import type { PageFiles } from "../../../../../kernel/page/page-files.ts"
import type { ProgramBytes } from "../../../../../kernel/page/fork/program-bytes.ts"
import type { ProgramPackage } from "../../../../../kernel/page/types/programs.ts"
import type { Runtime, RuntimeOptions } from "../../../../../runtime.ts"
import type { PlaceFiles } from "../../../../../kernel/page/api/catalog/places.ts"
import type { Beside } from "../../beside.ts"
import { type Behaviour, type FakeLanes, makeRuntime } from "../fake-worker.ts"

const encoder = new TextEncoder()
const decoder = new TextDecoder()
export const WASM = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0])
const EXEC = 0o111
const LARGEST_SHORT_SIZE = 0x7f
/** The same with a section behind it that nobody reads. It has one value in all of its bytes. */
export function wasmOf(size: number, value = 0): Uint8Array {
  const room = size - WASM.length - 6
  const sizes = Array.from({ length: 5 }, (_, at) => (room >>> (7 * at)) & LARGEST_SHORT_SIZE)
  const bytes = new Uint8Array(size).fill(value)
  bytes.set(WASM)
  bytes.set([0].concat(sizes.map((one, at) => (at < 4 ? one | 0x80 : one))), WASM.length)
  return bytes
}
/** What the build says about a program that it has prepared. */
export async function receiptFor(bytes: Uint8Array): Promise<PreparedReceipt> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes.slice()))
  const identity = { bytes: bytes.length, sha256: digest.toHex() }
  const what = { source: identity, output: identity, profile: InterruptProfile.Ordinary }
  return { revision: WAFFLIFY_REVISION, ...what, fork: null, functions: [] }
}

/** `hear` learns what each file of an installed program is to come from, before the page makes it. For before the start is over. */
export function hearFiles(files: PageFiles, hear: (source: Int32Array) => void): void {
  const inRust = files.inRust!
  const placesOf = inRust.placesOf.bind(inRust)
  inRust.placesOf = (patient) => {
    const places = placesOf(patient)
    hearing(places, hear)
    return places
  }
}
function hearing(places: Pick<PlaceFiles, "imageFile">, hear: (source: Int32Array) => void): void {
  const { imageFile } = places
  places.imageFile = (path, source, size) => {
    hear(source)
    return imageFile.call(places, path, source, size)
  }
}

/** The number of the adapter of what a path leads to. */
export function adapterOf({ beside, image }: World, path: string): number {
  const stat = new PathRows(beside.world).look(path, true)
  return image.adapted.of({ ...stat, version: versionOf(stat) })
}

export class World {
  readonly runtime: Runtime
  readonly files: PageFiles
  readonly beside: Beside
  readonly image: SystemImage
  readonly programBytes: ProgramBytes
  readonly placed: readonly (readonly [number, readonly string[]])[]
  readonly remembered: readonly string[]
  readonly started: readonly string[]
  readonly lanes: FakeLanes
  readonly compiled: readonly string[]
  readonly sent: readonly number[]
  readonly loseWorkspace: () => void
  constructor(later: Readonly<Record<string, Behaviour>> = {}, options: RuntimeOptions = {}) {
    const made = makeRuntime({}, options, undefined, later)
    const { runtime, files, beside, image, programBytes, placed, started, compiled, sent, lanes } =
      made
    this.runtime = runtime
    this.files = files
    this.beside = beside
    this.image = image
    this.programBytes = programBytes
    this.placed = placed
    this.remembered = made.remembered
    this.started = started
    this.lanes = lanes
    this.compiled = compiled
    this.sent = sent
    this.loseWorkspace = made.loseWorkspace
    worlds.push(this)
  }
  /** The same catalog operations as the installer, with a chance to act between them. */
  placeFiles({
    inspect,
    install,
  }: { inspect?: () => void; install?: () => void } = {}): PlaceFiles {
    const files = this.files.inRust.placesOf(this.files)
    return {
      makeDirs: (path) => files.makeDirs(path),
      patient: (work) => files.patient(work),
      stat(...given) {
        inspect?.()
        return files.stat(...given)
      },
      isImageFile() {
        inspect?.()
        return files.isImageFile()
      },
      unlink(path) {
        inspect?.()
        return files.unlink(path)
      },
      imageFile(...given) {
        install?.()
        return files.imageFile(...given)
      },
    }
  }
  exit = async (path: string, args: readonly string[] = []) =>
    (await this.runtime.run(path, args)).exit
  /** What a program printed. */
  print = async (path: string, args: readonly string[] = []): Promise<string> =>
    decoder.decode((await this.runtime.run(path, args)).stdout.bytes)
  /** Whether somebody could run this file. Nothing when there is none. */
  async mode(path: string): Promise<number | undefined> {
    await this.runtime.programs.ready
    const seen = this.beside.root.stat(path, false)
    return typeof seen === "number" || seen.type !== FileType.FILE ? undefined : seen.mode
  }
  async isRunnable(path: string): Promise<boolean> {
    return (((await this.mode(path)) ?? 0) & EXEC) !== 0
  }
  /** As a program would do it that replaces the file. */
  async replace(path: string, text: string): Promise<void> {
    await this.runtime.filesystem.remove(path)
    await this.runtime.filesystem.writeFile(path, text)
  }
}
const worlds: World[] = []
/** For the end of each test. */
export async function endWorlds(): Promise<void> {
  for (const { runtime } of worlds.splice(0)) await runtime.dispose().catch(() => {})
}

/** Runs `then` right after the next look at the files that the page makes with patience. */
export function afterNextLook(files: PageFiles, then: () => unknown): void {
  const { patient } = files
  files.patient = async (work) => {
    files.patient = patient
    const result = await patient.call(files, work)
    await then()
    return result
  }
}
/** No Worker of the tests has this number. */
const RIVAL = 7
const CHANGE_MS = 20
/** For a moment another Worker is in the middle of a change of names, as one that the system puts aside there. */
export function changeNames(files: PageFiles): void {
  const { w } = files
  const rival = new LockKeeper(files, RIVAL)
  rival.take()
  Atomics.add(w, Head.NAMES, 1)
  setTimeout(() => {
    Atomics.add(w, Head.NAMES, 1)
    rival.drop()
  }, CHANGE_MS)
}

export const failureOf = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => undefined,
    (error: unknown) => error,
  )
export async function until(isTrue: () => boolean | Promise<boolean>): Promise<void> {
  while (!(await isTrue())) await Bun.sleep(1)
}
/** Long enough for work that should not happen to happen. */
export const settle = (): Promise<void> => Bun.sleep(40)

interface Behaving {
  /** So many loads fail before one works. */
  readonly failures?: number
  readonly gate?: Promise<unknown>
  readonly bytes?: Uint8Array
  readonly prepared?: PreparedReceipt
}
/** A package with one program, `tool`, that has two paths. */
export class Tool {
  loads = 0
  disposals = 0
  readonly pkg: ProgramPackage
  constructor({ failures = 0, gate, bytes = WASM, prepared }: Behaving = {}) {
    const source = async (): Promise<Uint8Array> => {
      this.loads++
      if (this.loads <= failures) throw new Error("the source is not available")
      await gate
      return bytes
    }
    const dispose = async (): Promise<void> => void this.disposals++
    const program = { path: "/usr/bin/tool", aliases: ["/bin/tool"], source, prepared }
    this.pkg = { name: "tool", programs: [program], dispose }
  }
}
export const TOOL_PATHS = ["/usr/bin/tool", "/bin/tool"] as const
export const one = (name: string, more: object = {}): ProgramPackage => ({
  name,
  programs: [{ path: `/bin/${name}`, source: async () => WASM, ...more }],
})
/** A program that says which name it has. */
export const tell: Behaviour = async ({ argv, write }) => {
  await write(1, argv.join(" "))
  return 0
}
export const toolBehaviours = (behaviour: Behaviour): Record<string, Behaviour> =>
  Object.fromEntries(TOOL_PATHS.map((path) => [path, behaviour]))
export const bytesOf = (text: string): Uint8Array => encoder.encode(text)
