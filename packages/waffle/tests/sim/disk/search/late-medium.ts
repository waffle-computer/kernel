import { PAGE } from "../../../../kernel/tables/store.ts"
import type { DiskFile } from "../../../../store/disk/disk-file.ts"
import { APART } from "../../../../store/disk/flushes.ts"
import type { SegmentLog } from "../../../../store/disk/segment-log.ts"
import { SEGMENT } from "../../../../store/disk/space.ts"
import { LateCheck } from "./checks.ts"
import { type LateFiles, pageIn } from "./late-files.ts"
import { pickOf, type Referee, Wrong } from "./referee.ts"

const ROOTS = 2 * PAGE

const What = { ROOT: "root", LOG: "log", CONTENTS: "contents" } as const
type What = (typeof What)[keyof typeof What]
/** What a power cut leaves of the writes before one flush. */
const Arrives = {
  NOTHING: "nothing",
  ALL: "all",
  ROOT: What.ROOT,
  LOG: What.LOG,
  CONTENTS: What.CONTENTS,
  SOME: "some blocks",
} as const
type Arrives = (typeof Arrives)[keyof typeof Arrives]
/** Contents alone are what writes over a block that something older still needs. */
const ARRIVALS: readonly Arrives[] = [
  Arrives.NOTHING,
  Arrives.NOTHING,
  Arrives.NOTHING,
  Arrives.ALL,
  Arrives.ALL,
  Arrives.CONTENTS,
  Arrives.CONTENTS,
  Arrives.LOG,
  Arrives.ROOT,
  Arrives.SOME,
]

interface Part {
  readonly at: number
  readonly bytes: Uint8Array
}
interface Write extends Part {
  readonly what: What
}
/** What came of each of the last flushes. */
export interface Cut {
  readonly arrived: readonly Arrives[]
  /** Every page of this version of a file has got to the disk once. */
  hasAll(version: number): boolean
}

function longer(data: Uint8Array, size: number): Uint8Array<ArrayBuffer> {
  const other = new Uint8Array(size)
  other.set(data.subarray(0, size))
  return other
}
const blocksOf = ({ at, bytes }: Part): readonly Part[] =>
  Array.from({ length: Math.ceil(bytes.length / PAGE) }, (_, i) => ({
    at: at + i * PAGE,
    bytes: bytes.subarray(i * PAGE, (i + 1) * PAGE),
  }))
/** The blocks of a write that a power cut leaves. */
function partsOf(write: Write, arrives: Arrives, referee: Referee): readonly Part[] {
  if (arrives === Arrives.ALL || arrives === write.what) return blocksOf(write)
  if (arrives !== Arrives.SOME) return []
  return blocksOf(write).filter(() => referee.pick(2) === 1)
}

/**
 * The volume's file as everybody sees it, and the writes that the disk may not have yet: those before the last flushes,
 * and those that no flush has covered.
 */
export class LateMedium implements DiskFile {
  flushes = 0
  log: SegmentLog | undefined
  /** Everything is written, and the flush has not returned yet. */
  beforeFlush = (): void => {}
  /** With every write that is there for sure. */
  private sure: Uint8Array
  private readonly surePages = new Set<number>()
  /** The writes before each of the last flushes, oldest first, and at the end those since the last one. */
  private steps: Write[][] = [[]]
  constructor(
    private readonly files: LateFiles,
    private now = new Uint8Array(0),
  ) {
    this.sure = now.slice()
  }
  /** What somebody else finds who opens the file now. Whatever goes to this one afterwards does not get there. */
  copy(): LateMedium {
    const other = new LateMedium(this.files, this.now.slice())
    other.sure = this.sure.slice()
    for (const page of this.surePages) other.surePages.add(page)
    other.steps = this.steps.map((writes) => writes.slice())
    other.flushes = this.flushes
    return other
  }

  read(into: Uint8Array, { at }: { at: number }): number {
    const part = this.now.subarray(at, at + into.length)
    into.set(part)
    return part.length
  }
  write(from: Uint8Array, { at }: { at: number }): number {
    if (at + from.length > this.now.length) this.truncate(at + from.length)
    this.now.set(from, at)
    this.steps.at(-1)!.push({ at, bytes: from.slice(), what: this.whatIs(at) })
    return from.length
  }
  private whatIs(at: number): What {
    if (at < ROOTS) return What.ROOT
    return this.log?.segments.includes(Math.floor(at / SEGMENT)) ? What.LOG : What.CONTENTS
  }
  flush(): void {
    this.beforeFlush()
    this.flushes++
    this.steps.push([])
    if (this.steps.length <= APART + 1) return
    this.cover()
    for (const write of this.steps.shift()!) {
      if (write.at + write.bytes.length > this.sure.length) continue
      this.sure.set(write.bytes, write.at)
      for (const { bytes } of blocksOf(write)) this.surePages.add(pageIn(bytes))
    }
  }
  getSize(): number {
    return this.now.length
  }
  truncate(size: number): void {
    const { limit, isLimited } = this.files
    if (isLimited && size > Math.max(limit, this.now.length))
      throw new DOMException("the volume may not get longer", "QuotaExceededError")
    this.now = longer(this.now, size)
  }
  close(): void {}

  /** The length is never lost here. */
  private cover(): void {
    if (this.sure.length !== this.now.length) this.sure = longer(this.sure, this.now.length)
  }

  /** Runs `look` on what a power cut leaves, and takes it back afterwards. */
  afterCut<T>(referee: Referee, look: (file: LeftFile, cut: Cut) => T): T {
    this.cover()
    const undo: Part[] = []
    const pages = new Set<number>()
    const arrived = this.steps.map(() => pickOf(referee, ARRIVALS))
    const left = this.steps.flatMap((writes, i) =>
      writes.flatMap((write) => partsOf(write, arrived[i]!, referee)),
    )
    for (const { at, bytes } of left) {
      if (at + bytes.length > this.sure.length) continue
      undo.push({ at, bytes: this.sure.slice(at, at + bytes.length) })
      this.sure.set(bytes, at)
      pages.add(pageIn(bytes))
    }
    const hasAll = (version: number): boolean =>
      this.files.pagesOf(version).every((page) => pages.has(page) || this.surePages.has(page))
    try {
      return look(new LeftFile(this.sure), { arrived, hasAll })
    } finally {
      for (const { at, bytes } of undo.toReversed()) this.sure.set(bytes, at)
    }
  }
}

/** The file after a power cut, only for looking. Opening a volume may make its file longer, but writes nothing. */
export class LeftFile implements DiskFile {
  private size: number
  constructor(readonly data: Uint8Array) {
    this.size = data.length
  }
  read(into: Uint8Array, { at }: { at: number }): number {
    const part = this.data.subarray(at, Math.min(at + into.length, this.size))
    into.fill(0).set(part)
    return Math.max(0, Math.min(into.length, this.size - at))
  }
  write(_: Uint8Array, { at }: { at: number }): number {
    throw new Wrong({
      check: LateCheck.OPENS,
      cause: "opening a volume writes to its file",
      detail: `at ${at}`,
    })
  }
  flush(): void {}
  getSize(): number {
    return this.size
  }
  truncate(size: number): void {
    this.size = size
  }
  close(): void {}
}
