import type { MemoryFile } from "../../../store/memory-file.ts"
import { isRoot, Recorder, type Write } from "../../../store/recorder.ts"
import { FixedCheck, FixedWitness } from "./checks.ts"
import { Gap } from "./left-out-input.ts"
import { firstLoose, lastStep, look, save, storeOn, withoutTree } from "./recorded.ts"
import { fails, type Referee } from "./referee.ts"

/**
 * So many root records may arrive in half at one power cut. The disk format says: "After a crash any sector may be torn or old,
 * however many. But one power cut tears at most one of the two root records." A record fits into one sector, and the two are never
 * written for the same flush. If both were in half, no volume would be left, as `twoTornRecords` shows. A second copy of each
 * record would help, or one flush more between the two. After that put 2 here, and the volume has to open then too.
 *
 * Nothing else is limited: both records can be missing as far as the flushes allow, and so can all other writes.
 */
export const TORN_RECORDS_MOST: number = 1

/** How much of a record arrives when the power goes in the middle of its write. */
const HALF = 64
export const half = ({ at, bytes }: Write): Write => ({ at, bytes: bytes.slice(0, HALF) })

/** Enough for a new tree, and for the records that lead to it in both places. */
const SAVES = 6
const NEITHER_IS_WHOLE = "both root records"

/**
 * A tab saves a new tree. Its first record goes to one place, and the second one so many flushes later to the other that only the
 * first one can still be missing. Half of each arrives, and all else is there.
 */
export function twoTornRecords(referee: Referee): void {
  const start = withoutTree(Gap.COMMIT).file
  const old = look(storeOn(new Recorder(start)), "/old")
  const file = new Recorder(start)
  const store = storeOn(file)
  for (let i = 0; i < SAVES; i++) save(store, "/new", 40 + i)
  for (let end = 0; end <= lastStep(file); end++)
    for (const torn of pairsAt(file, end)) judge(leftOf(file, end, torn), old, end, referee)
}
/** The records before flush `end`, each with every one in the other place that this power cut can still take. */
function pairsAt({ steps }: Recorder, end: number): readonly (readonly Write[])[] {
  const before = steps.slice(firstLoose(end), end).flat().filter(isRoot)
  return steps[end]!.filter(isRoot).flatMap((last) =>
    before.filter(({ at }) => at !== last.at).map((first) => [first, last]),
  )
}
function leftOf(file: Recorder, end: number, torn: readonly Write[]): MemoryFile {
  const left = file.after(() => false)
  for (const write of file.steps.slice(0, end + 1).flat()) {
    const came = torn.includes(write) ? half(write) : write
    left.write(came.bytes, came)
  }
  left.flush()
  return left
}
function judge(left: MemoryFile, old: number, end: number, referee: Referee): void {
  const when = `two records came in half before flush ${end}`
  let now: number
  try {
    now = look(storeOn(left), "/old")
  } catch (error) {
    const { message } = error as Error
    if (TORN_RECORDS_MOST > 1 || !message.endsWith(NEITHER_IS_WHOLE))
      fails(FixedCheck.SAVED, "a volume does not open", `${message}, ${when}`)
    referee.sometimes(FixedWitness.TWO_TORN_RECORDS)
    return
  }
  if (now !== old) fails(FixedCheck.SAVED, "a saved file is another one", `/old = ${now}, ${when}`)
}
