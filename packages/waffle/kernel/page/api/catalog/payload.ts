/**
 * One load for all names of an installed program. A new file first awaits a private source so that
 * the page can check the program before a Worker ever runs it. Saved names can already have its digest.
 */
import { ownBytes } from "../../../../core/own-bytes.ts"
import type { PreparedReceipt } from "../../../../core/wasi/prepared-receipt.ts"
import { ProgramConflictError, type ProgramLoadState } from "../../types/programs.ts"
import { ProgramLoadKind } from "../../../../proc/types.ts"
import { Errno, NONE } from "../../../tables/layout.ts"
import { SOURCE_WORDS, type Stat as StoreStat } from "../../../tables/files.ts"
import { CannotBring } from "../../../late/pending.ts"
import { isSameSource, sourceOf, wordsOf } from "../../../late/source.ts"
import { unlessAborted } from "../../../late/aborts.ts"
import { tell } from "../../own/callbacks.ts"
import { KernelError } from "../../../tables/kernel-error.ts"
import type { Supplies } from "../../own/supplies.ts"
import type { EndOffer } from "../../fork/program-bytes.ts"
import type { Later } from "../later.ts"
import type { Machine } from "../page.ts"
import { Readers } from "./readers.ts"
import { type Compiler, compileFrom, Refused } from "./stream.ts"
import { check, discard, isScript, type Load, NotRunnable, readReceipt, whole } from "./loads.ts"
import type { Contents, Places } from "./places.ts"
import type { ProgramPlan } from "./plan.ts"
import { vouchFor } from "./vouching.ts"

export interface PayloadParts extends Pick<
  Machine,
  | "image"
  | "compiler"
  | "bring"
  | "placeCopies"
  | "offerBytes"
  | "remember"
  | "packedProblem"
  | "openLanes"
> {
  readonly places: Places
  readonly later: Pick<Later, "files">
}
export interface PayloadPlan extends Omit<ProgramPlan, "program" | "origin"> {
  readonly load: Load
  readonly onLoad: ((state: ProgramLoadState) => void) | undefined
}
type Lanes = Awaited<ReturnType<Machine["openLanes"]>>
const NOTHING = new Uint8Array(0)
/** A file that awaits something may not be empty. No program is so small. */
const UNKNOWN_SIZE = 1

export class Payload {
  /** Stands for the bytes while nobody knows them. */
  readonly unknown: Contents
  /** What the files await, or have. */
  private known: Contents
  /** Only while a buffered load is filling the first file. */
  private bytes: Uint8Array | undefined
  private loading: Promise<void> | undefined
  /** Only when the first load passed a path before the installer placed it. */
  private late: (() => Promise<void>) | undefined
  private refusedModule: Refused | undefined
  private isLoaded = false
  private readonly readers = new Readers()
  private streamed: { contents: Contents; receipt: PreparedReceipt; compiler: Compiler } | undefined
  /** Its last preload was refused, although its bytes may be there. */
  private isRefused = false
  private readonly closing = new AbortController()
  private readonly forget = new Map<Contents, () => void>()
  /** How to take the adapter from each of the files again. */
  private readonly adapted = new Map<string, () => void>()
  /** How to end each, by the number of the program. A load after a failure can bring another one. */
  private readonly offers = new Map<number, EndOffer>()

  constructor(
    readonly plan: PayloadPlan,
    private readonly supplies: Supplies,
    private readonly parts: Promise<PayloadParts>,
  ) {
    const source = crypto.getRandomValues(new Int32Array(SOURCE_WORDS))
    this.unknown = { source, size: sizeIn(plan.receipt) ?? UNKNOWN_SIZE }
    this.known = this.unknown
    this.answerFor(this.unknown)
  }

  /** A moved file from an earlier visit can already be waiting for the digest, under another name. */
  offerDigest(compiler: Compiler): void {
    const {
      receipt,
      adapter,
      paths: [path],
    } = this.plan
    if (adapter || !receipt) return
    let prepared: PreparedReceipt
    try {
      prepared = readReceipt(path, receipt)
    } catch {
      // A bad receipt is reported at load time, like the other program errors.
      return
    }
    // Programs that fork need their bytes again to make copies of their functions.
    if (prepared.fork !== null || prepared.copies?.length) return
    const { output } = prepared
    const contents = { source: wordsOf(output.sha256), size: output.bytes }
    this.streamed = { contents, receipt: prepared, compiler }
    this.answerFor(contents)
  }
  /** Loads the program for all of its files. Starts share one attempt and remember only a refusal of the module itself. */
  load(): Promise<void> {
    if (this.closing.signal.aborted) return Promise.reject(uninstalled())
    if (this.refusedModule) return Promise.reject(this.refusedModule)
    if (this.loading) return this.loading
    return this.track(this.run())
  }
  private track(loading: Promise<void>): Promise<void> {
    this.loading = loading
    loading.catch((error: unknown) => {
      if (this.loading === loading) this.loading = undefined
      if (error instanceof Refused && error.permanent) this.refusedModule = error
    })
    return loading
  }
  /** What still needs compiling, by image number or file path. */
  async preload(): Promise<string | number | undefined> {
    this.refusedModule = undefined
    await this.load()
    const [path] = this.plan.paths
    const { places, image } = await this.parts
    if (!(await places.isOurs(path))) throw replaced(path)
    if (this.isRefused) this.tell({ kind: ProgramLoadKind.LOADED })
    this.isRefused = false
    // The file loader only opens files with bytes. Image files hold a digest instead.
    const own = image.find(this.known.source)
    if (own !== NONE) return own
    return this.streamed ? undefined : path
  }
  /** It could not run, whatever its own bytes are. The next preload tries again. */
  refuse(error: Error): void {
    this.isRefused = true
    this.tell({ kind: ProgramLoadKind.ERROR, error })
  }
  /** Loads nothing any more, and tells a load that goes on to stop. */
  readonly stop = (): void => {
    this.closing.abort(uninstalled())
    this.readers.stop()
  }
  /** The same, and settles when that load has ended. It ends soon, also when the app never answers. */
  async close(): Promise<void> {
    this.stop()
    await this.loading?.catch(() => {})
    for (const forget of this.forget.values()) forget()
    for (const undo of this.adapted.values()) undo()
    this.forget.clear()
    this.adapted.clear()
  }

  private async run(): Promise<void> {
    const { signal } = this.closing
    // Before the app hears anything, because it may end this program at once.
    const attempt = this.beginAttempt()
    this.isLoaded = this.isRefused = false
    this.tell({ kind: ProgramLoadKind.PREPARING })
    try {
      signal.throwIfAborted()
      if (this.streamed) await this.compile(this.streamed, attempt.signal)
      else await this.buffer(attempt.signal)
      signal.throwIfAborted()
      this.isLoaded = true
      this.tell({ kind: ProgramLoadKind.LOADED })
    } catch (error) {
      attempt.fail(error)
      this.tell({ kind: ProgramLoadKind.ERROR, error })
      throw error
    } finally {
      this.bytes = undefined
    }
  }
  /**
   * What the source of the program gets as its signal. It is aborted when this attempt fails, or when the program goes. After a load
   * that went well only the second can happen, and the app may still listen for it. No `AbortSignal.any`: WebKit never frees a page
   * that listens to one.
   */
  private beginAttempt(): { readonly signal: AbortSignal; readonly fail: (why: unknown) => void } {
    const { signal: closing } = this.closing
    const either = new AbortController()
    const stop = (): void => either.abort(closing.reason)
    closing.addEventListener("abort", stop, { once: true })
    return {
      signal: either.signal,
      fail(why) {
        closing.removeEventListener("abort", stop)
        either.abort(why)
      },
    }
  }
  /** Side by side. When one fails, this load doesn't wait for the other, which may never come. */
  private async buffer(signal: AbortSignal): Promise<void> {
    const {
      receipt,
      paths: [path],
      load,
    } = this.plan
    const prepared = receipt === undefined ? undefined : readReceipt(path, receipt)
    const input = load(signal)
    try {
      const [lanes, answer] = await Promise.all([this.openLanes(signal), input])
      signal.throwIfAborted()
      if (
        !lanes &&
        prepared?.fork === null &&
        prepared.copies?.length &&
        (await this.parts).compiler
      )
        throw new NotRunnable(path, "has addresses for fork but never forks")
      const bytes = await whole(answer, signal)
      signal.throwIfAborted()
      await this.put(bytes, lanes, prepared)
    } catch (error) {
      void input.then(discard, () => {})
      throw error
    }
  }
  /** Nothing for a program like any other. No file may have an adapter before there is a Worker that can start it. */
  private openLanes(signal: AbortSignal): Promise<Lanes | undefined> {
    const { adapter } = this.plan
    const opening = adapter
      ? this.parts.then(({ openLanes }) => openLanes())
      : Promise.resolve(undefined)
    return unlessAborted(opening, signal)
  }
  private async compile(
    { contents, receipt, compiler }: NonNullable<Payload["streamed"]>,
    signal: AbortSignal,
  ): Promise<void> {
    const parts = await this.parts
    const { image } = parts
    const {
      load,
      paths: [path],
    } = this.plan
    const { source, size } = contents
    const own = image.find(source)
    const inImage = own !== NONE && image.sizeOf(own) === size
    if (!inImage && image.vouched.compiledAt(source, size) === NONE) {
      const compiled = await compileFrom(compiler, load, path, receipt.output, signal)
      signal.throwIfAborted()
      const id = vouchFor(parts, contents, receipt)
      if (id === NONE) throw new NotRunnable(path, "is one more than the kernel can know")
      compiler.share({ ...compiled, id })
      if (id >= image.entries.length) image.vouched.compiled(id)
    }
    await this.give(contents, undefined)
  }
  private async put(
    bytes: Uint8Array,
    lanes: Lanes | undefined,
    prepared: PreparedReceipt | undefined,
  ): Promise<void> {
    const is = { source: await sourceOf(bytes), size: bytes.length }
    const [path] = this.plan.paths
    check(path, bytes, is, prepared)
    if (lanes && isScript(bytes))
      throw new NotRunnable(path, "is a script, and only a WebAssembly program can have an adapter")
    const parts = await this.parts
    const { image, bring, packedProblem } = parts
    // What the build has written into a program counts only when its receipt has shown whose bytes these are.
    const problem = prepared && packedProblem(bytes, prepared.copies)
    if (problem) throw new NotRunnable(path, problem)
    // Before a file has the bytes, or a Worker could take them for those of a stranger.
    const number = prepared && vouchFor(parts, is, prepared)
    if (number === NONE) throw new NotRunnable(path, "is one more than the kernel can know")
    const contents = { source: this.standIn(is.source), size: is.size }
    const { row } = await this.give(contents, lanes)
    this.bytes = bytes
    // Every Worker has the system's own programs already.
    const isOfSystem = image.find(is.source) !== NONE
    if (isOfSystem && !lanes) return
    // Once an uninstall has begun, nobody would end the offer.
    const isStaying = !this.closing.signal.aborted
    if (prepared?.fork && isStaying && !isOfSystem) this.offerBytes(parts, number!, is)
    const errno = await bring(row, contents.source, this.closing.signal)
    if (errno < 0) throw new KernelError(-errno, path)
  }
  /**
   * What the files await for bytes with this hash. That is the hash itself, except for a program with an adapter: with the hash
   * of a system program, a Worker would have the bytes at once, before the page could say that the file has an adapter.
   */
  private standIn(hash: Int32Array): Int32Array {
    if (!this.plan.adapter) return hash
    return hash.map((word, i) => word ^ this.unknown.source[i]!)
  }
  /** For the copies of its functions that a Worker makes when the build's can't be had. */
  private offerBytes({ offerBytes }: PayloadParts, number: number, { source }: Contents): void {
    if (this.offers.has(number)) return
    const atHand = (): Promise<Uint8Array | undefined> => this.read(this.standIn(source))
    // Its files are left alone. Somebody may have changed them, and a program that runs needs what they had.
    const again = (signal: AbortSignal) => this.reload(source, signal)
    this.offers.set(number, offerBytes(number, { atHand, again, leaving: this.closing.signal }))
  }
  /** The app can change a buffer it owns, also while it is being hashed. */
  private async reload(source: Int32Array, signal: AbortSignal): Promise<Uint8Array> {
    const input = await this.plan.load(signal)
    const bytes = input instanceof Uint8Array ? ownBytes(input) : await whole(input, signal)
    if (isSameSource(await sourceOf(bytes), source)) return bytes
    throw new NotRunnable(this.plan.paths[0], "is another one now than when it was started")
  }
  /** Its files go, and programs that began in them may still fork. */
  async endOffers(): Promise<void> {
    const all = Array.from(this.offers.values())
    this.offers.clear()
    await Promise.all(all.map((end) => end()))
  }
  /** Tells all files what they await. Answers one that needs it. */
  private async give(contents: Contents, lanes: Lanes | undefined): Promise<StoreStat> {
    const { places } = await this.parts
    const before = this.known
    if (isSameSource(before.source, contents.source)) contents = before
    this.answerFor(contents)
    const files: StoreStat[] = []
    // After a failure half way, some await what the others don't any more.
    const sources = new Set([before, this.unknown])
    this.known = contents
    for (const path of this.plan.paths)
      for (const from of sources) {
        const file = await places.change(path, from, contents)
        if (!file) continue
        if (lanes) this.adapt(path, file, lanes)
        files.push(file)
      }
    this.late =
      files.length < this.plan.paths.length ? () => this.giveAliases(places, lanes) : undefined
    const [file] = files
    if (!file) throw replaced(this.plan.paths[0])
    return file
  }
  /**
   * The file still awaits what only this page can bring, and so it is ours, and nothing can start from it yet. Whatever a program
   * writes there later is not what gets the adapter here.
   */
  private adapt(path: string, file: StoreStat, lanes: Lanes): void {
    this.adapted.get(path)?.()
    const undo = lanes.adapt(file, this.plan.adapter!)
    if (!undo) throw new NotRunnable(path, "is one more with an adapter than the kernel can know")
    this.adapted.set(path, undo)
  }

  private answerFor(contents: Contents): void {
    if (this.forget.has(contents)) return
    const { source, size } = contents
    this.forget.set(contents, this.supplies.add(source, this.bring, size !== UNKNOWN_SIZE))
  }
  /**
   * A failed download is a read error. Only a refusal of verified code returns ENOEXEC.
   * A shell may then try to read the same file as a script.
   */
  private readonly bring = async (source: Int32Array, signal: AbortSignal): Promise<Uint8Array> => {
    try {
      return isSameSource(source, this.unknown.source)
        ? await this.first()
        : await this.again(source, signal)
    } catch (error) {
      if (error instanceof Refused) throw new CannotBring(Errno.NOEXEC)
      throw error instanceof KernelError ? new CannotBring(error.errno) : error
    }
  }
  /** Somebody wants a program that isn't loaded yet. Its file awaits something else afterwards, so they look again. */
  private async first(): Promise<Uint8Array> {
    await this.load()
    // Another start may already be changing an alias. Keep each change and its adapter in the same load.
    if (this.late) await this.track(this.load().then(this.late))
    return NOTHING
  }
  private async giveAliases(places: Places, lanes: Lanes | undefined): Promise<void> {
    for (const path of this.plan.paths) {
      const file = await places.change(path, this.unknown, this.known)
      this.closing.signal.throwIfAborted()
      if (file && lanes) this.adapt(path, file, lanes)
    }
  }
  /** The bytes for another path, or for a file that did not get them because a load failed near its end. */
  private async again(source: Int32Array, signal: AbortSignal): Promise<Uint8Array> {
    if (this.streamed) {
      this.closing.signal.throwIfAborted()
      return this.readers.read(signal, (stop) => this.readStreamed(source, stop))
    }
    // The load itself needs the buffer to fill its first file. All other reads wait for the adapter.
    if (this.bytes) return this.bytes
    if (this.plan.adapter) await this.load()
    const bytes = await this.read(source)
    if (bytes) return bytes
    if (this.isLoaded) this.loading = undefined
    await this.load()
    return (await this.read(source)) ?? NOTHING
  }
  /** A moved file may be the first use of these bytes in this runtime. */
  private async readStreamed(source: Int32Array, signal: AbortSignal): Promise<Uint8Array> {
    const present = await this.read(source)
    signal.throwIfAborted()
    if (present) return present
    const bytes = await this.reload(source, signal)
    signal.throwIfAborted()
    if (this.isLoaded) return bytes
    const { contents, receipt } = this.streamed!
    const parts = await this.parts
    const [path] = this.plan.paths
    check(path, bytes, { source, size: bytes.length }, receipt)
    const problem = parts.packedProblem(bytes, receipt.copies)
    if (problem) throw new NotRunnable(path, problem)
    if (vouchFor(parts, contents, receipt) === NONE)
      throw new NotRunnable(path, "is one more than the kernel can know")
    return bytes
  }
  /** From one of the files. Programs can write to those, also while the page reads, so only the hash says that these are the bytes. */
  private async read(source: Int32Array): Promise<Uint8Array | undefined> {
    const { places, later } = await this.parts
    const { store } = await later.files()
    for (const path of this.plan.paths) {
      if (!(await places.isFilled(path))) continue
      const bytes = await store.contents.read(path)
      // Somebody may have changed what is there since that look.
      if (!(bytes instanceof Uint8Array)) continue
      if (isSameSource(this.standIn(await sourceOf(bytes)), source)) return bytes
    }
    return undefined
  }
  private tell(state: ProgramLoadState): void {
    if (this.closing.signal.aborted || !this.plan.onLoad) return
    tell(this.plan.onLoad, Object.freeze(state))
  }
}
/** For whoever looks at the files before the bytes are there. A receipt that is no good says so when they come. */
function sizeIn(receipt: unknown): number | undefined {
  const { output } = (receipt ?? {}) as Partial<PreparedReceipt>
  const size = output?.bytes
  return Number.isSafeInteger(size) && size! > UNKNOWN_SIZE ? size : undefined
}
const uninstalled = (): Error => new DOMException("Program is being uninstalled", "AbortError")
const replaced = (path: string): ProgramConflictError =>
  new ProgramConflictError(path, "somebody has replaced its file")
