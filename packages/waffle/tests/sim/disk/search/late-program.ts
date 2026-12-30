export { useRust } from "./mounted.ts"
import { OpenFlag, Errno } from "../../../../kernel/tables/files.ts"
import { PAGE, type Sizes as StoreSizes } from "../../../../kernel/tables/store.ts"
import { lostSince } from "../../../../store/disk/disk-hold.ts"
import type { DiskFile } from "../../../../store/disk/disk-file.ts"
import { APART } from "../../../../store/disk/flushes.ts"
import { LateCheck, LateWitness } from "./checks.ts"
import { FIRST_FILLING, FIRST_VERSION, LateFiles } from "./late-files.ts"
import { ActKind, type FileChange, type LateAct, type LateInput } from "./late-input.ts"
import { type Cut, LateMedium } from "./late-medium.ts"
import { mounted, type Mounted } from "./mounted.ts"
import { flushAhead } from "./recorded.ts"
import { type Finding, findingOf, type Referee, Wrong } from "./referee.ts"

const SIZES: StoreSizes = { inodes: 64, dentries: 128, handles: 8, pages: 128 }
const GONE = -Errno.NOENT
const UNREADABLE = -Errno.IO
/** Not what one write has left there. */
const MIXED = -1000
/** A write was not over: whatever is there is right. */
const ANY = -2000
/** Power cuts that are tried after each act that flushed, and before each flush returns. */
const CUTS = 4
const CUTS_BEFORE = 2
const STEPS = 12
const MODE = 0o644

/** The version of each file, or why there is none. */
type Values = ReadonlyMap<string, number>
/** The files as one save has left them. */
interface Commit {
  readonly flushes: number
  readonly files: Values
  /** Nothing was called saved, but it can be there. */
  readonly isLoose: boolean
}

const isSame = (found: number, saved: number): boolean => found === saved || saved === ANY
const shown = (files: Values): string =>
  Array.from(files)
    .filter(([, value]) => value !== GONE)
    .map(([name, value]) => `${name}=${value}`)
    .join(" ") || "nothing"

/**
 * One volume that is opened again and again. At a power cut each of the last flushes, and what came after them, is there,
 * or missing, or there in part. What a sync had called saved before them has to be there all the same. Only a file that
 * was changed since then may be unreadable, and only when the contents of its newer version did not arrive.
 */
class LateHistory {
  private readonly files: LateFiles
  private medium: LateMedium
  private at!: Mounted
  private values: Map<string, number>
  private commits: Commit[] = []
  private version = FIRST_VERSION
  /** The file that is being written. */
  private writing: string | undefined
  /** Found before a flush returned. Thrown there, the disk would take it for a flush that failed. */
  private wrong: unknown
  private isAfterCut = false
  /** The Worker ends before so many more flushes return, or not in this act. */
  private flushesLeft = Infinity
  /** What a Worker left that has ended in the middle of a save. The rest of that save goes to a file that nobody opens. */
  private left: { readonly medium: LateMedium; readonly commits: Commit[] } | undefined
  constructor(
    private readonly input: LateInput,
    private readonly referee: Referee,
  ) {
    this.files = new LateFiles(input.limitMiB)
    this.values = new Map(this.files.names.map((name) => [name, GONE]))
    this.medium = this.watched(new LateMedium(this.files))
  }

  play(): void {
    this.open(this.input.checkpointAt)
    if (this.files.isLimited) this.fill()
    for (const act of this.input.acts) this.act(act)
  }

  private act(act: LateAct): void {
    const { flushes } = this.medium
    const isEarly = this.isAfterCut && flushes < APART
    this.flushesLeft = (isEarly ? act.endsEarly : act.ends) ?? Infinity
    this.doIt(act)
    this.flushesLeft = Infinity
    if (this.wrong) throw this.wrong
    if (this.left) this.goOnAfter(this.left, act)
    if (this.medium.flushes === flushes) return
    for (let cuts = CUTS; cuts > 0; cuts--) this.look()
    if (act.isCut) this.goOn(act)
  }
  private doIt({ kind, changes, checkpointAt }: LateAct): void {
    switch (kind) {
      case ActKind.CHANGE:
        for (const change of changes) this.change(change)
        return this.save()
      case ActKind.KEEP:
        for (const change of changes) this.change(change)
        return
      case ActKind.SAVE:
        return this.save()
      case ActKind.STEPS:
        this.referee.note("a few steps for the tree")
        for (let steps = STEPS; steps > 0 && this.at.disk.step(); steps--);
        flushAhead(this.at, APART)
        return
      case ActKind.MAKE_ROOM:
        return this.putDown()
      case ActKind.OPEN:
        this.open(checkpointAt)
        return this.save()
    }
  }

  // ---- What programs do ----

  private open(checkpointAt: number): void {
    this.medium.log = undefined
    this.at = this.tab(this.medium)
    this.medium.log = this.at.disk.log
    this.at.disk.checkpointAt = checkpointAt
    this.referee.note("open")
    this.compare(this.valuesOf(this.at))
  }
  /** This commit and all after it. Before the first one the volume was empty. */
  private since(first: number): readonly Commit[] {
    if (first >= 0) return this.commits.slice(first)
    const files = new Map(this.files.names.map((name) => [name, GONE]))
    const empty: Commit = { flushes: 0, files, isLoose: false }
    return [empty].concat(this.commits)
  }
  /** Without a power cut the files are those of the last save. */
  private compare(found: Values): void {
    const sure = this.commits.findLastIndex(({ isLoose }) => !isLoose)
    const last = this.since(sure)
    const isThere = ({ files }: Commit): boolean =>
      this.files.names.every((name) => isSame(found.get(name)!, files.get(name)!))
    this.referee.checked(LateCheck.STAYS)
    if (!last.some(isThere))
      throw new Wrong({
        check: LateCheck.STAYS,
        cause: "the volume does not show the last save",
        detail: `found ${shown(found)}, and was ${shown(last[0]!.files)}`,
      })
    this.values = new Map(found)
  }

  /** Until nothing more goes in. Then a few are deleted again. */
  private fill(): void {
    let version = FIRST_FILLING
    for (const name of this.files.filling) {
      if (!this.write(name, ++version)) break
      this.save()
    }
    const there = this.files.filling.filter((name) => this.values.get(name) !== GONE)
    for (const number of this.input.emptied) this.delete(there[number % there.length]!)
    this.save()
  }
  private change({ path, isDeleted }: FileChange): void {
    if (isDeleted) this.delete(path)
    else this.write(path, ++this.version)
  }
  private delete(name: string): void {
    this.during(name, () => this.at.store.unlink(name))
    this.values.set(name, GONE)
    this.referee.note(`${name} is deleted`)
  }
  /** False when there is no room. Then the file is deleted. */
  private write(name: string, version: number): boolean {
    const { store } = this.at
    const { isLimited } = this.files
    const bytes = this.files.contentsOf(version)
    const flags = OpenFlag.CREAT | OpenFlag.WRITE | (isLimited ? OpenFlag.TRUNC : 0)
    const count = this.during(name, () => {
      const h = store.open(name, flags, MODE)
      if (h < 0) return h
      const wrote = store.write(h, bytes, 0)
      store.close(h)
      return wrote
    })
    this.values.set(name, version)
    this.referee.checked(LateCheck.REPLIES)
    if (count === bytes.length) {
      this.referee.note(`${name} = ${version}, ${this.files.lengthOf(version)} pages`)
      return true
    }
    if (!isLimited) this.refused(`write of ${name}: ${count}`)
    this.referee.sometimes(LateWitness.REFUSED)
    this.referee.note(`${name}: no room, ${count}`)
    this.delete(name)
    return false
  }
  private refused(detail: string): never {
    throw new Wrong({ check: LateCheck.REPLIES, cause: "a call fails with room for it", detail })
  }
  /** A full volume is saved in the middle of that too, to make room. */
  private during<T>(name: string, work: () => T): T {
    const { flushes } = this.medium
    this.writing = name
    const result = work()
    if (this.medium.flushes > flushes) this.commits.push(this.state(true))
    this.writing = undefined
    return result
  }
  private save(): void {
    const { store, disk } = this.at
    // As a program hears it.
    const { ticket, result } = store.save()
    disk.save(true)
    if (ticket !== undefined) disk.answer(ticket)
    const errno = ticket === undefined ? result : store.saved(ticket)
    if (errno === 0) {
      this.saved()
      return
    }
    if (!this.files.isLimited) this.refused(`save: ${errno}`)
    this.commits.push(this.state(true))
    this.referee.note(`not saved: ${errno}, flush ${this.medium.flushes}`)
  }
  private saved(): void {
    this.commits.push(this.state(false))
    this.referee.note(`saved, flush ${this.medium.flushes}`)
  }
  /** Contents go to the disk before their commit. Without a flush nothing of it is saved. */
  private putDown(): void {
    const { flushes } = this.medium
    const { disk } = this.at
    disk.putDown()
    if (this.medium.flushes > flushes && disk.refusal === 0) this.saved()
    else this.referee.note("room is made in memory")
  }
  private state(isLoose: boolean): Commit {
    const files = new Map(this.values)
    if (this.writing) files.set(this.writing, ANY)
    return { flushes: this.medium.flushes, files, isLoose }
  }

  // ---- What it shows ----

  private tab(file: DiskFile): Mounted {
    return mounted(file, SIZES)
  }
  private valuesOf(at: Mounted): Values {
    return new Map(this.files.names.map((name) => [name, this.valueOf(at, name)]))
  }
  private valueOf({ store }: Mounted, path: string): number {
    const h = store.open(path, OpenFlag.READ, 0)
    if (h < 0) return h
    const page = new Int32Array(PAGE / 4)
    const bytes = new Uint8Array(page.buffer)
    const first = store.read(h, bytes, 0)
    const value = first === PAGE ? page[0]! : MIXED
    const pages = value > 0 ? this.files.lengthOf(value) : 0
    let isWhole = pages > 0 && this.files.isPage(page, value, 0)
    let error = Math.min(first, 0)
    for (let i = 1; i < pages && isWhole; i++) {
      const count = store.read(h, bytes, i * PAGE)
      error = Math.min(count, 0)
      isWhole = count === PAGE && this.files.isPage(page, value, i)
    }
    // It ends there.
    isWhole &&= store.read(h, bytes, pages * PAGE) === 0
    store.close(h)
    if (error < 0) return error
    return isWhole ? value : MIXED
  }

  // ---- After a power cut ----

  private watched(medium: LateMedium): LateMedium {
    medium.beforeFlush = () => this.beforeFlush(medium)
    return medium
  }
  private beforeFlush(medium: LateMedium): void {
    if (this.left) return
    if (this.flushesLeft-- <= 0) {
      this.left = { medium: medium.copy(), commits: this.commits.concat(this.state(true)) }
      return
    }
    try {
      for (let cuts = CUTS_BEFORE; cuts > 0; cuts--) this.look([this.state(true)])
    } catch (error) {
      this.wrong ??= error
    }
  }

  /** `onItsWay`: what is being saved. */
  private look(onItsWay: readonly Commit[] = []): void {
    const last = this.possible.concat(onItsWay)
    this.medium.afterCut(this.referee, (file, cut) => this.judge(file, cut, last))
  }
  /** What a power cut now may leave, with the oldest one first, which it has to leave. */
  private get possible(): readonly Commit[] {
    const { flushes } = this.medium
    return this.since(
      this.commits.findLastIndex((commit) => !commit.isLoose && commit.flushes <= flushes - APART),
    )
  }
  /** `last`: what may be there, with the oldest commit that has to be there at the front. */
  private judge(file: DiskFile, cut: Cut, last: readonly Commit[]): void {
    const what = `at flush ${this.medium.flushes}, of the last ones came: ${cut.arrived.join(", ")}`
    const after = this.opened(file, what)
    const found = this.valuesOf(after)
    const isTold = lostSince(after.store.w) !== undefined
    if (isTold) this.referee.sometimes(LateWitness.TOLD)
    this.referee.checked(LateCheck.STATE)
    if (last.some((_, i) => this.isState(found, last, i, cut))) return
    const told = isTold ? "it says that something is missing" : "it says nothing"
    throw new Wrong({
      check: LateCheck.STATE,
      cause: this.causeOf(found, last),
      detail: `found ${shown(found)}, saved ${shown(last[0]!.files)}, ${told}, ${what}`,
    })
  }
  private opened(file: DiskFile, what: string): Mounted {
    this.referee.checked(LateCheck.OPENS)
    try {
      return this.tab(file)
    } catch (error) {
      if (error instanceof Wrong) throw error
      const detail = `${(error as Error).message}, ${what}`
      throw new Wrong({ check: LateCheck.OPENS, cause: "a volume does not open", detail })
    }
  }
  /** Is it what commit `i` has left? A file that was changed after the first one may be unreadable if its contents did not arrive. */
  private isState(found: Values, last: readonly Commit[], i: number, cut: Cut): boolean {
    return this.files.names.every((name) => {
      const [value, saved] = [found.get(name)!, last[i]!.files.get(name)!]
      if (isSame(value, saved)) return true
      const isChanged = saved !== last[0]!.files.get(name)
      // A file that this commit has deleted has no contents that could be missing.
      const isMissing = value === UNREADABLE && isChanged && saved > 0 && !cut.hasAll(saved)
      if (isMissing) this.referee.sometimes(LateWitness.UNREADABLE)
      return isMissing
    })
  }
  private causeOf(found: Values, last: readonly Commit[]): string {
    const saved = last[0]!.files
    const isOld = (name: string): boolean =>
      last.every(({ files }) => files.get(name) === saved.get(name))
    const old = this.files.names.filter(
      (name) => isOld(name) && found.get(name) !== saved.get(name),
    )
    if (old.some((name) => found.get(name) !== UNREADABLE)) return "an old file is missing"
    if (old.length > 0) return "an old file cannot be read"
    const isUnreadable = this.files.names.some((name) => found.get(name) === UNREADABLE)
    return isUnreadable ? "a changed file cannot be read" : "no commit has left this"
  }

  /** The Worker has ended, but not the system. So the next one finds all that was written, also what no flush has covered. */
  private goOnAfter(
    { medium, commits }: { medium: LateMedium; commits: Commit[] },
    { checkpointAt }: LateAct,
  ): void {
    this.left = undefined
    this.medium = this.watched(medium)
    this.commits = commits
    this.referee.note(`all of that after flush ${medium.flushes} did not happen: the Worker ended`)
    this.referee.sometimes(LateWitness.KILLED)
    this.open(checkpointAt)
  }
  /** The power is really cut, and everything goes on from there. */
  private goOn({ checkpointAt }: LateAct): void {
    const { flushes } = this.medium
    if (!this.commits.some((commit) => commit.flushes <= flushes - APART)) return
    const last = this.possible
    const { data, arrived } = this.medium.afterCut(this.referee, (file, cut) => {
      const data = file.data.slice()
      this.judge(file, cut, last)
      return { data, arrived: cut.arrived }
    })
    this.medium = this.watched(new LateMedium(this.files, data))
    this.isAfterCut = true
    this.referee.note(`the power is cut, and of the last flushes came: ${arrived.join(", ")}`)
    this.referee.sometimes(LateWitness.WENT_ON)
    this.at = this.opened(this.medium, "after a power cut")
    this.medium.log = this.at.disk.log
    this.at.disk.checkpointAt = checkpointAt
    this.values = new Map(this.valuesOf(this.at))
    // All of this is on the disk.
    this.commits = [{ flushes: -APART, files: new Map(this.values), isLoose: false }]
  }
}

export function play(input: LateInput, referee: Referee): Promise<Finding | undefined> {
  return findingOf(() => new LateHistory(input, referee).play())
}
