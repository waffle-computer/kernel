/**
 * The bytes of one program, for all of its paths. Nobody knows what they are before they are loaded, so each file first awaits
 * a source that stands for nothing. Whoever wants the program asks for that one, and the load gives the files the right one.
 */
import { ownBytes } from "../../../../core/own-bytes.ts"
import type { PreparedReceipt } from "../../../../core/wasi/prepared-receipt.ts"
import { ProgramConflictError, type ProgramLoadState } from "../../types/programs.ts"
import { ProgramLoadKind } from "../../../../proc/types.ts"
import { NONE } from "../../../tables/layout.ts"
import { SOURCE_WORDS, type Stat as StoreStat } from "../../../tables/files.ts"
import type { PageAdapter } from "../../../lane/adapters.ts"
import { CannotBring } from "../../../late/pending.ts"
import { isSameSource, sourceOf } from "../../../late/source.ts"
import { unlessAborted } from "../../../late/aborts.ts"
import { tell } from "../../own/callbacks.ts"
import { KernelError } from "../../../tables/kernel-error.ts"
import type { Supplies } from "../../own/supplies.ts"
import type { EndOffer } from "../../fork/program-bytes.ts"
import type { Later } from "../later.ts"
import type { Machine } from "../page.ts"
import { check, isScript, type Load, NotRunnable } from "./loads.ts"
import type { Contents, Places } from "./places.ts"
import type { ProgramPlan } from "./plan.ts"
import { vouchFor } from "./vouching.ts"

export interface PayloadParts extends Pick<
  Machine,
  "image" | "bring" | "placeCopies" | "offerBytes" | "remember" | "packedProblem" | "openLanes"
> {
  readonly places: Places
  readonly later: Pick<Later, "files">
}
export interface PayloadPlan extends Omit<ProgramPlan, "program" | "origin"> {
  readonly load: Load
  /** Where the JavaScript is that the program brings along. */
  readonly adapter: PageAdapter | undefined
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
  /** Only while a load goes on. Afterwards one of the files has them. */
  private bytes: Uint8Array | undefined
  private loading: Promise<void> | undefined
  private isLoaded = false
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

  /** Loads the program and puts its bytes into one of its files. All who want it share this, and after a failure the next one tries again. */
  load(): Promise<void> {
    if (this.closing.signal.aborted) return Promise.reject(uninstalled())
    if (this.loading) return this.loading
    const loading = this.run()
    this.loading = loading
    loading.catch(() => (this.loading = undefined))
    return loading
  }
  /** The same for somebody who wants to run it under its own name. */
  async preload(): Promise<void> {
    await this.load()
    const [path] = this.plan.paths
    const { places } = await this.parts
    if (!(await places.isOurs(path))) throw replaced(path)
    if (this.isRefused) this.tell({ kind: ProgramLoadKind.LOADED })
    this.isRefused = false
  }
  /** It could not run, whatever its own bytes are. The next preload tries again. */
  refuse(error: Error): void {
    this.isRefused = true
    this.tell({ kind: ProgramLoadKind.ERROR, error })
  }
  /** Loads nothing any more, and tells a load that goes on to stop. */
  readonly stop = (): void => this.closing.abort(uninstalled())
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
      const [lanes, bytes] = await this.gather(attempt.signal)
      signal.throwIfAborted()
      await this.put(bytes, lanes)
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
  private gather(signal: AbortSignal): Promise<[Lanes | undefined, Uint8Array]> {
    return Promise.all([this.openLanes(signal), this.plan.load(signal)])
  }
  /** Nothing for a program like any other. No file may have an adapter before there is a Worker that can start it. */
  private openLanes(signal: AbortSignal): Promise<Lanes | undefined> {
    const { adapter } = this.plan
    const opening = adapter
      ? this.parts.then(({ openLanes }) => openLanes())
      : Promise.resolve(undefined)
    return unlessAborted(opening, signal)
  }
  private async put(bytes: Uint8Array, lanes: Lanes | undefined): Promise<void> {
    const is = { source: await sourceOf(bytes), size: bytes.length }
    const { receipt, paths } = this.plan
    const [path] = paths
    const prepared = check(path, bytes, is, receipt)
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
    const again = async (signal: AbortSignal): Promise<Uint8Array> => {
      // The app may use its own for something else, also while they are hashed.
      const bytes = ownBytes(await this.plan.load(signal))
      if (isSameSource(await sourceOf(bytes), source)) return bytes
      throw new Error(`Program ${this.plan.paths[0]} is another one now than when it was started`)
    }
    this.offers.set(number, offerBytes(number, { atHand, again, leaving: this.closing.signal }))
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
    for (const path of this.plan.paths)
      for (const from of new Set([before, this.unknown])) {
        const file = await places.change(path, from, contents)
        if (!file) continue
        if (lanes) this.adapt(path, file, lanes)
        files.push(file)
      }
    this.known = contents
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
   * To a program, bytes that the page refuses are a file that can't be read. After `ENOEXEC` a shell would read the file as
   * a script, and that could be the next load, with other bytes. Only `onLoad` hears why.
   */
  private readonly bring = async (source: Int32Array): Promise<Uint8Array> => {
    try {
      return isSameSource(source, this.unknown.source)
        ? await this.first()
        : await this.again(source)
    } catch (error) {
      throw error instanceof KernelError ? new CannotBring(error.errno) : error
    }
  }
  /** Somebody wants a program that isn't loaded yet. Its file awaits something else afterwards, so they look again. */
  private async first(): Promise<Uint8Array> {
    await this.load()
    return NOTHING
  }
  /** The bytes for another path, or for a file that did not get them because a load failed near its end. */
  private async again(source: Int32Array): Promise<Uint8Array> {
    const bytes = this.bytes ?? (await this.read(source))
    if (bytes) return bytes
    if (this.isLoaded) this.loading = undefined
    await this.load()
    return (await this.read(source)) ?? NOTHING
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
