/**
 * Gives a new file or link its name, in place of what has that name now, in one change. Whoever looks sees the old one or the
 * new one, and so does the next start after a crash.
 *
 * Each request has an operation, a name that its caller has made up. Who does not know whether a request got through can
 * make it again: it is done once, and answered the same way each time, for as long as its volume remembers the operation.
 */
import { inTypeScript } from "../files-in-typescript.ts"
import { Errno, VfsErrnoError } from "../../../../vfs/errno.ts"
import { ActsAs, type PageFilesInRust } from "../../../core.ts"
import { FileType, Errno as StoreErrno, type Stat as StoreStat } from "../../../tables/files.ts"
import { Head } from "../../../tables/store.ts"
import type { EntryVersion } from "../../types/rooted.ts"
import { ROOT } from "../files/rights.ts"
import type { Saved } from "../files/saving.ts"
import { failure, must, type Steps } from "../files/steps.ts"
import { Area, type Receipt } from "./area.ts"
import { digestOfText } from "./digest.ts"
import { type Folder, isDirectory, mustBe } from "./folder.ts"
import type { Session } from "./session.ts"
import { entryVersion, isSameVersion } from "./versions.ts"
import { End } from "./walk.ts"
import { type Walker, walkerOf } from "./walker.ts"

/** Somebody who moves directories all the time cannot keep the page busy forever. */
const TRIES = 5

export interface Conditions {
  /** Only this one is replaced. */
  readonly ifVersion?: EntryVersion
  /** Only a new name. */
  readonly exclusive?: boolean
  readonly ifSize?: bigint
  /** Only a file that has no second name. */
  readonly ifSingleLink?: boolean
}
export interface Order extends Conditions {
  readonly operation: string
  readonly isDurable: boolean
  readonly path: string
  /** A link at the end of the path stays, and what it leads to is replaced. */
  readonly follow: boolean
}
/** What gets the name. */
export interface Candidate {
  /** Stands for all that it is. The same for one that is made again. */
  print(): Promise<string>
  /** Its name in the area, where it waits from then on. */
  wait(area: Area): Promise<string>
  /** A caller can reuse its own stage if the request was refused. */
  readonly keepOnRefusal: boolean
  /** The request is done, by this one or by an earlier one like it. */
  used(area: Area): Promise<void>
}
export interface Replaced {
  readonly version: EntryVersion
  /** Counts the changes up to this one. */
  readonly mutation: number
  /** For a durable order. */
  readonly saved?: Saved
}
export type Outcome =
  | { readonly version: EntryVersion; readonly saved: Saved }
  /** Nothing was done, or that is so long ago that nobody knows. */
  | { readonly version?: undefined; readonly isForgotten: boolean }
interface Job {
  readonly area: Area
  readonly folder: Folder
  readonly order: Order
  readonly id: string
  /** Its name in the area. */
  readonly file: string
}

const retry = (why: string): VfsErrnoError => new VfsErrnoError(Errno.EAGAIN, why)
/** Why what the path leads to is not replaced. An errno, or for whom the page would do it. */
function admit({ ifVersion, exclusive, ifSize, ifSingleLink }: Conditions, walk: Walker): number {
  const { found, hasSlash, isThere, user } = walk
  if (exclusive && isThere) return -StoreErrno.EXIST
  mustBe(ifVersion, walk)
  if (isDirectory(walk)) return -StoreErrno.ISDIR
  if (hasSlash) return -StoreErrno.NOTDIR
  if (ifSize !== undefined && (!isThere || BigInt(found.size) !== ifSize))
    throw retry("The file does not have the expected size")
  if (ifSingleLink && isThere && found.nlink > 1) throw retry("The file has more than one name")
  const errno = walk.mayChangeNames()
  return errno < 0 ? errno : user
}
/** Whether the file that is replaced must be as somebody has seen it, and not only the same one. */
const hasSeen = ({ ifVersion, ifSize, ifSingleLink }: Conditions): boolean =>
  ifVersion !== undefined || ifSize !== undefined || ifSingleLink === true
const printOf = ({ path, follow, ...order }: Order, { ino }: Folder, content: string) => {
  const { ifVersion: version, exclusive, ifSize, ifSingleLink } = order
  const seen = version && [version.file, version.content, version.metadata, version.entry]
  const conditions = [seen, exclusive, ifSize?.toString(), ifSingleLink]
  return digestOfText(JSON.stringify([ino, path, follow, content, conditions]))
}

export class Replacing {
  private readonly steps: Steps
  /** By the numbers of their volumes. */
  private readonly areas = new Map<number, Promise<Area>>()
  /** Repeats wait for the same operation. New publications also take turns in their volume. */
  private readonly running = new Map<string | Area, Promise<unknown>>()
  /** The changes that were counted for a receipt. Only this session knows them. */
  private readonly mutations = new WeakMap<Receipt, number>()

  constructor(private readonly session: Session) {
    this.steps = session.steps
  }

  async areaOf(volume: number): Promise<Area> {
    const known = this.areas.get(volume) ?? this.openArea(volume)
    const area = await known
    if (await area.isThere()) return area
    // Where programs may change the root of a volume, one can have taken the directory away while it was empty.
    if (this.areas.get(volume) === known) this.areas.delete(volume)
    await this.session.close(area)
    return this.areaOf(volume)
  }
  private openArea(volume: number): Promise<Area> {
    const area = Area.open(this.steps, volume).then((opened) => this.session.keep(opened))
    this.areas.set(volume, area)
    // The next one who wants it tries again.
    area.catch(() => this.areas.delete(volume))
    return area
  }

  async replace(folder: Folder, order: Order, candidate: Candidate): Promise<Replaced> {
    const { volume } = folder
    if (order.isDurable && !this.session.saving.keeps(volume))
      throw failure(StoreErrno.NOTSUP, order.path)
    const id = await digestOfText(order.operation)
    return this.inTurn(`${volume} ${id}`, async () => {
      const request = await printOf(order, folder, await candidate.print())
      const area = await this.areaOf(volume)
      const old = area.get(id)
      if (old && old.request !== request)
        throw new VfsErrnoError(Errno.EINVAL, "The operation was used for another request")
      const receipt = old ?? (await this.carryOut({ area, folder, order, id }, request, candidate))
      const saved = order.isDurable ? await this.session.saving.all() : undefined
      await candidate.used(area)
      const mutation = this.mutations.get(receipt) ?? this.changes
      return { version: receipt.version, mutation, ...(saved && { saved }) }
    })
  }
  /** What has become of an operation in a volume. The answer is saved too, if the volume is. */
  async find(volume: number, operation: string): Promise<Outcome> {
    const id = await digestOfText(operation)
    return this.inTurn(`${volume} ${id}`, async () => {
      const area = await this.areaOf(volume)
      const receipt = area.get(id)
      if (!receipt) return { isForgotten: area.hasForgotten }
      return { version: receipt.version, saved: await this.session.saving.all() }
    })
  }
  private async inTurn<T>(key: string | Area, work: () => Promise<T>): Promise<T> {
    const before = this.running.get(key)
    const own = before ? before.then(work, work) : work()
    this.running.set(key, own)
    try {
      return await own
    } finally {
      if (this.running.get(key) === own) this.running.delete(key)
    }
  }

  private async carryOut(
    from: Omit<Job, "file">,
    request: string,
    candidate: Candidate,
  ): Promise<Receipt> {
    const { area, order } = from
    // A failed cleanup must not let repeated attempts pile up more waiting files.
    if (area.needsCleanup) await this.inTurn(area, () => area.clean())
    const file = await candidate.wait(area)
    try {
      // Save the waiting file before taking a turn. Other writes can share this save or pass it.
      if (order.isDurable) await this.session.saving.sync()
      return await this.inTurn(area, () => this.publish({ ...from, file }, request))
    } catch (error) {
      if (!candidate.keepOnRefusal) await area.release(file).catch(() => {})
      throw error
    }
  }
  /** Only the record, move and retirement must be in the same order on the page and after restart. */
  private async publish(job: Job, request: string): Promise<Receipt> {
    const { area, id, file } = job
    // Another publication may have left a record while this one was preparing its file.
    if (area.needsCleanup) await area.clean()
    try {
      const receipt = await this.tryOut(job, request)
      area.keep(id, receipt)
      return receipt
    } catch (error) {
      area.refuse(id, file)
      throw error
    } finally {
      // A failed cleanup cannot undo a move or replace the original error.
      if (area.needsCleanup) await area.clean().catch(() => {})
    }
  }
  private async tryOut(job: Job, request: string): Promise<Receipt> {
    const { area, file, id, order } = job
    for (let tries = 0; tries < TRIES; tries++) {
      const receipt = await this.announce(job, area.newReceipt(request, file))
      if (receipt && (await this.move(job, receipt))) return receipt
      if (receipt) await area.takeBack(id)
    }
    throw retry(`Somebody keeps changing the way to ${order.path}`)
  }
  /** Writes down what will be. Nothing when the file did not have the right owner, which it has now. */
  private async announce(
    { area, file, folder, id, order }: Job,
    plan: Omit<Receipt, "version">,
  ): Promise<Receipt | undefined> {
    const { files } = this.steps
    const walk = walkerOf(files)
    let own: StoreStat | undefined
    let receipt: Receipt | undefined
    const look = (): number => {
      const waits = this.look(walk, folder, order, area, file)
      if (typeof waits === "number") return waits
      own = waits
      receipt = isOf(walk, own) ? { ...plan, version: entryVersion(own, walk) } : undefined
      return ROOT
    }
    const change = (): number =>
      receipt
        ? area.write(id, receipt)
        : inTypeScript(files).chown(area.row, file, walk.user, walk.user)
    const inRust = (rust: PageFilesInRust): number =>
      receipt
        ? area.write(id, receipt)
        : rust.chown(file, walk.user, { acts: ActsAs.Itself, from: area.row, expected: own })
    must(await this.steps.lookAndChange(look, change, inRust), order.path)
    return receipt
  }
  /** Carries out what was announced. False when the path leads somewhere else by now, or the file is not the same. */
  private async move(job: Job, receipt: Receipt): Promise<boolean> {
    const { area, file, folder, order } = job
    const { files } = this.steps
    const walk = walkerOf(files)
    let same: StoreStat | undefined
    const look = (): number => {
      const own = this.look(walk, folder, order, area, file)
      if (typeof own === "number") return own
      const isSame = isOf(walk, own) && isSameVersion(entryVersion(own, walk), receipt.version)
      same = isSame ? own : undefined
      return ROOT
    }
    const counted = (errno: number | undefined): number | undefined => {
      if (errno === 0) this.mutations.set(receipt, this.changes)
      return errno
    }
    const change = (): number =>
      same ? counted(inTypeScript(files).rename(area.row, file, walk.directory, walk.name))! : 0
    const inRust = (rust: PageFilesInRust): number | undefined => {
      if (!same) return 0
      const own = { from: area.row, expected: same, unchanged: same, changed: same }
      const acts = walk.user === ROOT ? ActsAs.Itself : ActsAs.ForUser
      return counted(
        walk.again(
          (path, other) => rust.rename(file, path, { acts, ...own, other }),
          hasSeen(order),
        ),
      )
    }
    must(await this.steps.lookAndChange(look, change, inRust), order.path)
    return same !== undefined
  }
  /** For the first half of a hold: follows the path once more, and answers what waits, or an errno. */
  private look(
    walk: Walker,
    folder: Folder,
    order: Order,
    area: Area,
    file: string,
  ): StoreStat | number {
    const { files } = this.steps
    const reached = folder.reach(walk, order.path, order.follow ? End.FILE : End.NAME)
    const errno = reached < 0 ? reached : admit(order, walk)
    if (errno < 0) return errno
    if (!files.inRust) files.actFor(ROOT, ROOT)
    return area.look(file)
  }
  private get changes(): number {
    return Atomics.load(this.session.files.w, Head.CHANGES) >>> 0
  }
}

/** Whether a file belongs to whom it would if it were made there. Of a link, nobody cares. */
const isOf = ({ user }: Walker, { type, uid }: StoreStat): boolean =>
  type === FileType.LINK || uid === user
