/**
 * The bytes of one program, for all of its paths. Nobody knows what they are before they are loaded, so each file first awaits
 * a source that stands for nothing. Whoever wants the program asks for that one, and the load gives the files the right one.
 */
import { ProgramConflictError, type ProgramLoadState } from "../../types/programs.ts"
import { ProgramLoadKind } from "../../../../proc/types.ts"
import { NONE, SOURCE_WORDS } from "../../../core.ts"
import { CannotBring } from "../../../late/pending.ts"
import { isSameSource, sourceOf } from "../../../late/source.ts"
import { tell } from "../../own/callbacks.ts"
import { KernelError } from "../../own/kernel-error.ts"
import type { Supplies } from "../../own/supplies.ts"
import type { Later } from "../later.ts"
import type { Machine } from "../page.ts"
import type { EndOffer } from "../../program-bytes.ts"
import { check, type Load, NotRunnable } from "./loads.ts"
import type { Contents, Places } from "./places.ts"
import type { ProgramPlan } from "./plan.ts"
import { vouchFor } from "./vouching.ts"

export interface PayloadParts extends Pick<
  Machine,
  "image" | "bring" | "placeCopies" | "offerBytes" | "packedProblem"
> {
  readonly places: Places
  readonly later: Pick<Later, "files">
}
export interface PayloadPlan extends Omit<ProgramPlan, "program"> {
  readonly load: Load
  readonly onLoad: ((state: ProgramLoadState) => void) | undefined
}
const NOTHING = new Uint8Array(0)
/** A file that awaits something may not be empty. */
const UNKNOWN_SIZE = 1

export class Payload {
  /** Stands for the bytes while nobody knows them. */
  readonly unknown: Contents = {
    source: crypto.getRandomValues(new Int32Array(SOURCE_WORDS)),
    size: UNKNOWN_SIZE,
  }
  /** What the files await, or have. */
  private known = this.unknown
  /** Only while a load goes on. Afterwards one of the files has them. */
  private bytes: Uint8Array | undefined
  private loading: Promise<void> | undefined
  private isLoaded = false
  /** Its last preload was refused, although its bytes may be there. */
  private isRefused = false
  private readonly closing = new AbortController()
  private readonly forget = new Map<Contents, () => void>()
  /** How to end each, by the number of the program. A load after a failure can bring another one. */
  private readonly offers = new Map<number, EndOffer>()

  constructor(
    readonly plan: PayloadPlan,
    private readonly supplies: Supplies,
    private readonly parts: Promise<PayloadParts>,
  ) {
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
    this.forget.clear()
  }

  private async run(): Promise<void> {
    const { signal } = this.closing
    this.isLoaded = this.isRefused = false
    this.tell({ kind: ProgramLoadKind.PREPARING })
    try {
      const bytes = await this.plan.load(signal)
      signal.throwIfAborted()
      await this.put(bytes)
      signal.throwIfAborted()
      this.isLoaded = true
      this.tell({ kind: ProgramLoadKind.LOADED })
    } catch (error) {
      this.tell({ kind: ProgramLoadKind.ERROR, error })
      throw error
    } finally {
      this.bytes = undefined
    }
  }
  private async put(bytes: Uint8Array): Promise<void> {
    const contents = { source: await sourceOf(bytes), size: bytes.length }
    const { receipt, paths } = this.plan
    const [path] = paths
    const prepared = check(path, bytes, contents, receipt)
    const parts = await this.parts
    const { image, bring, packedProblem } = parts
    // What the build has written into a program counts only when its receipt has shown whose bytes these are.
    const problem = prepared && packedProblem(bytes, prepared.copies)
    if (problem) throw new NotRunnable(path, problem)
    // Before a file has the bytes, or a Worker could take them for those of a stranger.
    const number = prepared && vouchFor(parts, contents, prepared)
    if (number === NONE) throw new NotRunnable(path, "is one more than the kernel can know")
    const row = await this.give(contents)
    this.bytes = bytes
    // Every Worker has the system's own programs already.
    if (image.find(contents.source) !== NONE) return
    // Once an uninstall has begun, nobody would end the offer.
    const isStaying = !this.closing.signal.aborted
    if (prepared?.fork && isStaying) this.offerBytes(parts, number!, contents)
    const errno = await bring(row, contents.source, this.closing.signal)
    if (errno < 0) throw new KernelError(-errno, path)
  }
  /** For the copies of its functions that a Worker makes when the build's can't be had. */
  private offerBytes({ offerBytes }: PayloadParts, number: number, { source }: Contents): void {
    if (this.offers.has(number)) return
    const atHand = (): Promise<Uint8Array | undefined> => this.read(source)
    // Its files are left alone. Somebody may have changed them, and a program that runs needs what they had.
    const again = async (signal: AbortSignal): Promise<Uint8Array> => {
      // The app may use its own for something else, also while they are hashed. A `slice` of a `Buffer` is no copy.
      const bytes = new Uint8Array(await this.plan.load(signal))
      if (isSameSource(await sourceOf(bytes), source)) return bytes
      throw new Error(`Program ${this.plan.paths[0]} is another one now than when it was started`)
    }
    this.offers.set(number, offerBytes(number, { atHand, again }))
  }
  /** Its files go, and programs that began in them may still fork, until `signal`. */
  async endOffers(signal: AbortSignal): Promise<void> {
    const all = Array.from(this.offers.values())
    this.offers.clear()
    await Promise.all(all.map((end) => end(signal)))
  }
  /** Tells all files what they await. Answers the row of one that needs it. */
  private async give(contents: Contents): Promise<number> {
    const { places } = await this.parts
    const before = this.known
    if (isSameSource(before.source, contents.source)) contents = before
    this.answerFor(contents)
    const rows: number[] = []
    // After a failure half way, some await what the others don't any more.
    for (const path of this.plan.paths)
      for (const from of new Set([before, this.unknown])) {
        const row = await places.change(path, from, contents)
        if (row !== undefined) rows.push(row)
      }
    this.known = contents
    const [row] = rows
    if (row === undefined) throw replaced(this.plan.paths[0])
    return row
  }

  private answerFor(contents: Contents): void {
    if (this.forget.has(contents)) return
    this.forget.set(contents, this.supplies.add(contents.source, this.bring))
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
      if (isSameSource(await sourceOf(bytes), source)) return bytes
    }
    return undefined
  }
  private tell(state: ProgramLoadState): void {
    if (this.closing.signal.aborted || !this.plan.onLoad) return
    tell(this.plan.onLoad, Object.freeze(state))
  }
}
const uninstalled = (): Error => new DOMException("Program is being uninstalled", "AbortError")
const replaced = (path: string): ProgramConflictError =>
  new ProgramConflictError(path, "somebody has replaced its file")
