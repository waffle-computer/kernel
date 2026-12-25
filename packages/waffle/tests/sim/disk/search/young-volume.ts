import type { StoreSizes } from "../../../kernel/core.ts"
import { HandleLost } from "../../../../store/disk/disk-file.ts"
import { isRoot, Recorder } from "../../../store/recorder.ts"
import { FixedCheck } from "./checks.ts"
import { firstLoose, lastStep, look, save, tabOn } from "./recorded.ts"
import { fails } from "./referee.ts"
import { opened } from "./told.ts"

const SIZES: StoreSizes = { inodes: 64, dentries: 128, handles: 8, pages: 128 }
/** The first tab ends in one of so many flushes. After that its volume is as old as any other. */
const FIRST_FLUSHES = 6
/** The second one leads away from the first one's tree, and then its blocks are used again. */
const TREES = 2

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
 * first root record leads to. If a power cut takes the last flushes and leaves only a newer record, the volume still opens.
 */
export function youngFirstRecord(): void {
  for (let flushes = 0; flushes < FIRST_FLUSHES; flushes++) endsAfter(flushes)
}
function endsAfter(flushes: number): void {
  const file = new EndingFile()
  const all: Saved[] = []
  const first = tabOn(file, SIZES)
  file.left = flushes
  for (let i = 1; file.left >= 0; i++) {
    save(first.store, `/first${i}`, i)
    if (file.left >= 0) all.push({ path: `/first${i}`, value: i, flushes: lastStep(file) })
  }
  file.left = Infinity
  const { store, disk } = tabOn(file, SIZES)
  disk.checkpointAt = 0
  for (let i = 1; disk.checkpoints < TREES; i++) {
    save(store, `/next${i}`, i)
    all.push({ path: `/next${i}`, value: i, flushes: lastStep(file) })
    while (disk.step());
  }
  for (let end = 0; end < lastStep(file); end++) onlyRecordOf(file, end, all, flushes)
}
function onlyRecordOf(file: Recorder, end: number, all: readonly Saved[], first: number): void {
  const sure = firstLoose(end)
  const when = `the first tab had ${first} flushes, and of those from ${sure} on only the root record of ${end} came`
  const left = file.after((step, write) => step < sure || (step === end && isRoot(write)))
  const { store } = opened(left, SIZES, when)
  for (const { path, value, flushes } of all) {
    const now = look(store, path)
    if (flushes <= sure && now !== value)
      fails(FixedCheck.SAVED, "what was saved is gone", `${path} = ${now}, ${when}`)
  }
}
