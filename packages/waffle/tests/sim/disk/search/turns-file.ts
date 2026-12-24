import { PAGE } from "../../../kernel/core.ts"
import { type DiskFile, HandleLost } from "../../../../store/disk/disk-file.ts"
import { R } from "../../../../store/disk/root.ts"
import type { SegmentLog } from "../../../../store/disk/segment-log.ts"
import { SEGMENT } from "../../../../store/disk/space.ts"
import { MemoryFile } from "../../../store/memory-file.ts"
import { ROOT_BYTES, WholeRoots } from "../whole-roots.ts"
import { TurnWitness } from "./checks.ts"
import { pickOf, type Referee } from "./referee.ts"
import { Mishap, type MishapPlan, type TurnsInput } from "./turns-input.ts"

const ROOTS = 2 * PAGE
const ROOT_PLACES = [0, PAGE] as const
const MARK = R.OWNER * 4
/** Right before the mark, inside it and right after it a write ends as often as at all other bytes together. */
const MARK_ENDS = [0, MARK, MARK + 1, MARK + 4, MARK + 7, MARK + 8, ROOT_BYTES] as const
/** In a young volume, half of the torn records have fewer bytes than this. The name at the front has 8. */
const FEW_BYTES = 10
/** After a group got to the log, one write in three throws, and most of these end the file. */
const AFTER_GROUP: readonly Mishap[] = [
  Mishap.NONE,
  Mishap.NONE,
  Mishap.NONE,
  Mishap.NONE,
  Mishap.NONE,
  Mishap.NONE,
  Mishap.REFUSES,
  Mishap.ENDS,
  Mishap.ENDS,
]
const CALM: MishapPlan = { what: Mishap.NONE, after: 0, times: 0, isRootOnly: false }

/** The volume's file for all tabs, and what the disk is going to do to one of the next calls. */
export class SharedFile {
  medium = new MemoryFile()
  private plan = CALM
  private calls = 0
  private readsLeft = Infinity
  private readonly wholeRoots = new WholeRoots()
  /** The places where the disk has had a whole root record for certain. Whatever comes later, the volume is not new any more. */
  private readonly certainRoots = new Set<number>()
  /** Hears of every write that has changed a root record. */
  onRoot = (_tab: number): void => {}
  constructor(
    private readonly input: TurnsInput,
    readonly referee: Referee,
  ) {}

  arm(plan: MishapPlan): void {
    this.plan = plan
    this.calls = 0
  }
  disarm(): void {
    this.plan = CALM
    this.readsLeft = Infinity
  }
  endAfterReads(count: number): void {
    this.readsLeft = count
  }

  nextMishap(isRoot: boolean): Mishap {
    const { what, after, times, isRootOnly } = this.plan
    if (what === Mishap.NONE || (isRootOnly && !isRoot)) return Mishap.NONE
    const call = this.calls++
    const last = what === Mishap.ENDS ? after : after + times - 1
    return call >= after && call <= last ? what : Mishap.NONE
  }
  endsAtRead(): boolean {
    return this.readsLeft-- <= 0
  }
  afterGroup(): Mishap {
    if (!this.input.hasLateThrows) return Mishap.NONE
    const what = pickOf(this.referee, AFTER_GROUP)
    if (what !== Mishap.NONE)
      this.referee.note("all of the commit is in the log, and the write throws")
    return what
  }
  /** So many bytes of a write arrive. */
  endOf(length: number, isRoot: boolean): number {
    if (!isRoot) return this.referee.pick(length + 1)
    const end = this.referee.pick(2) === 0 ? this.likelyEnd() : this.referee.pick(length + 1)
    this.referee.sometimes(TurnWitness.TORN_ROOT)
    this.referee.note(`a root record is torn at ${end}`)
    return end
  }
  private likelyEnd(): number {
    return this.input.isYoung ? this.referee.pick(FEW_BYTES) : pickOf(this.referee, MARK_ENDS)
  }
  ended(): void {
    this.readsLeft = Infinity
    this.referee.sometimes(TurnWitness.ENDED)
    this.referee.note("the file ends")
    if (this.input.isForgetful) this.medium.forget()
  }
  flush(): void {
    this.medium.flush()
    this.noteRoots()
  }
  wantRoot(record: Uint8Array): void {
    this.wholeRoots.want(record)
  }
  /** Whoever finds a new volume writes its first two records, also without being asked. */
  get isNew(): boolean {
    return this.certainRoots.size < ROOT_PLACES.length
  }
  /** `file` is this one or what a power cut would leave. It has a whole root record, or the disk has had one for certain. */
  mustHaveRoot(file: DiskFile): boolean {
    return this.certainRoots.size > 0 || this.rootsIn(file).length > 0
  }
  private rootsIn(file: DiskFile): readonly number[] {
    return ROOT_PLACES.filter((at) => {
      const record = new Uint8Array(ROOT_BYTES)
      file.read(record, { at })
      return this.wholeRoots.isWhole(record)
    })
  }
  private noteRoots(): void {
    if (!this.isNew) return
    const certain = this.medium.crashed(() => false)
    for (const place of this.rootsIn(certain)) this.certainRoots.add(place)
  }

  /** The power is cut, and what that leaves is on the disk. */
  cutPower(): void {
    this.medium = this.crashed()
    this.noteRoots()
  }
  /** What a power cut leaves: every sector, none, or some of them. */
  crashed(): MemoryFile {
    const kind = this.referee.pick(3)
    const keeps = (): boolean => (kind === 2 ? this.referee.pick(2) === 1 : kind === 0)
    return this.medium.crashed(keeps, this.referee.pick(2) === 0)
  }
}

/** The file as one tab has it open. */
export class TabFile implements DiskFile {
  isLost = false
  log: SegmentLog | undefined
  /** Where this tab has left a part of a root record. */
  readonly torn = new Set<number>()
  constructor(
    private readonly file: SharedFile,
    private readonly tab: number,
  ) {}

  private assertOpen(): void {
    if (this.isLost) throw new HandleLost("closed")
  }
  private end(): never {
    this.isLost = true
    this.file.ended()
    throw new HandleLost("the browser")
  }
  read(into: Uint8Array, options: { at: number }): number {
    this.assertOpen()
    if (this.file.endsAtRead()) this.end()
    return this.file.medium.read(into, options)
  }
  write(from: Uint8Array, options: { at: number }): number {
    this.assertOpen()
    const isRoot = options.at < ROOTS
    const mishap = this.file.nextMishap(isRoot)
    const part =
      mishap === Mishap.NONE ? from : from.subarray(0, this.file.endOf(from.length, isRoot))
    if (isRoot) this.noteRoot(part, from, options.at)
    const isGroup = mishap === Mishap.NONE && this.isGroup(from, options.at)
    const late = isGroup ? this.file.afterGroup() : mishap
    this.file.medium.write(part, options)
    if (late === Mishap.REFUSES) throw new DOMException("no more room", "QuotaExceededError")
    if (late === Mishap.ENDS) this.end()
    return part.length
  }
  /** The log also writes zeros where its next group goes. */
  private isGroup(from: Uint8Array, at: number): boolean {
    if (!this.log) return false
    const { segment, at: next } = this.log.place
    return at === segment * SEGMENT + next && from.some((byte) => byte !== 0)
  }
  private noteRoot(part: Uint8Array, record: Uint8Array, at: number): void {
    this.file.wantRoot(record)
    const old = this.file.medium.bytesAt(at, part.length)
    const hasChanged = part.some((byte, i) => byte !== old[i])
    if (part.length === record.length) this.torn.delete(at)
    else if (hasChanged) this.torn.add(at)
    if (hasChanged) this.file.onRoot(this.tab)
  }
  flush(): void {
    this.assertOpen()
    if (this.file.nextMishap(false) === Mishap.ENDS) this.end()
    this.file.flush()
  }
  getSize(): number {
    this.assertOpen()
    return this.file.medium.getSize()
  }
  truncate(size: number): void {
    this.assertOpen()
    this.file.medium.truncate(size)
  }
  close(): void {}
}
