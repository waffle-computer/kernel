import type { Sizes as StoreSizes } from "../../../../kernel/tables/store.ts"
import { HandleLost } from "../../../../store/disk/disk-file.ts"
import { isRoot, Recorder, type Write } from "../../../store/recorder.ts"
import { FixedCheck } from "./checks.ts"
import type { MemoryFile } from "../../../store/memory-file.ts"
import { firstLoose, lastStep, look, save, storeOn, tabOn } from "./recorded.ts"
import { fails } from "./referee.ts"
import { opened } from "./told.ts"

const SIZES: StoreSizes = { inodes: 64, dentries: 128, handles: 8, pages: 128 }
/** The first tab ends in one of so many flushes. After that its volume is as old as any other. */
const FIRST_FLUSHES = 6
/** The second one leads away from the first one's tree, and then its blocks are used again. */
const TREES = 2
/** So many bytes of a record arrive when the disk refuses the rest. */
const HALF = 64

/** The file ends for its tab in the middle of a flush. All that was written is there, as long as the power stays on. */
class EndingFile extends Recorder {
  /** So many more flushes return. */
  left = Infinity
  override flush(): void {
    if (this.left-- <= 0) throw new HandleLost("the tab has ended")
    super.flush()
  }
}
interface Saved {
  readonly path: string
  readonly value: number
  /** When so many flushes had returned, the program heard that it is saved. */
  readonly flushes: number
}

/**
 * The first tab of a new volume ends in one of its first flushes. The next one saves, and its trees take the place of what the
 * first root record leads to. If a power cut takes the last flushes and leaves only a newer record, the volume still opens. It
 * also opens when the disk had refused half of the next tab's record, which goes to the file only once another one is there for good.
 */
export function youngFirstRecord(): void {
  for (let flushes = 0; flushes < FIRST_FLUSHES; flushes++) {
    endsAfter(flushes, new EndingFile())
    // Half of the only record beside something else is refused.
    if (flushes > 0) endsAfter(flushes, new EndingFile(withoutRecords()), true)
  }
}
/** A first save, and a power cut took its records. The next first tab makes the volume anew and notes that something is missing. */
function withoutRecords(): MemoryFile {
  const file = new Recorder()
  save(storeOn(file), "/gone", 1)
  return file.after((_, write) => !isRoot(write))
}
/** `hasLoss`: the next tab hears that a person knows of a loss, so its record doesn't say the same as those that are there. */
function endsAfter(flushes: number, file: EndingFile, hasLoss = false): void {
  const all: Saved[] = []
  const first = tabOn(file, SIZES)
  file.left = flushes
  for (let i = 1; file.left >= 0; i++) {
    save(first.store, `/first${i}`, i)
    if (file.left >= 0) all.push({ path: `/first${i}`, value: i, flushes: lastStep(file) })
  }
  file.left = Infinity
  const earlier = file.steps.flat().length
  const { store, disk } = tabOn(file, SIZES)
  disk.checkpointAt = 0
  if (hasLoss) disk.forgetLoss()
  for (let i = 1; disk.checkpoints < TREES; i++) {
    save(store, `/next${i}`, i)
    all.push({ path: `/next${i}`, value: i, flushes: lastStep(file) })
    while (disk.step());
  }
  const cuts = newRecords(file, earlier)
  const what = `the first tab had ${flushes} flushes${hasLoss ? ", after a loss" : ""}`
  for (let end = 0; end < lastStep(file); end++) {
    const records = file.steps[end]!.filter(isRoot)
    onlyRecordOf(file, end, records, all, what)
    if (!records.some((record) => cuts.has(record))) continue
    const halves = records.map((record) => (cuts.has(record) ? halfOf(record) : record))
    onlyRecordOf(file, end, halves, all, `${what}, half a record`)
  }
}
const halfOf = ({ at, bytes }: Write): Write => ({ at, bytes: bytes.subarray(0, HALF) })
/** After so many writes. The same record once more leaves its place whole, however much of it the disk takes. */
export function newRecords(file: Recorder, earlier: number): ReadonlySet<Write> {
  const found = new Set<Write>()
  const last = new Map<number, Uint8Array>()
  for (const [i, write] of file.steps.flat().entries()) {
    if (!isRoot(write)) continue
    const isSame = last.get(write.at)?.every((byte, at) => byte === write.bytes[at]) ?? false
    if (i >= earlier && !isSame) found.add(write)
    last.set(write.at, write.bytes)
  }
  return found
}
function onlyRecordOf(
  file: Recorder,
  end: number,
  records: readonly Write[],
  all: readonly Saved[],
  what: string,
): void {
  const sure = firstLoose(end)
  const when = `${what}, and of those from ${sure} on only the root record of ${end} came`
  const left = file.after((step) => step < sure)
  for (const { at, bytes } of records) left.write(bytes, { at })
  left.flush()
  const { store } = opened(left, SIZES, when)
  for (const { path, value, flushes } of all) {
    const now = look(store, path)
    if (flushes <= sure && now !== value)
      fails(FixedCheck.SAVED, "what was saved is gone", `${path} = ${now}, ${when}`)
  }
}
