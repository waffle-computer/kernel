import { lostSince } from "../../../../store/disk/disk-hold.ts"
import { MemoryFile } from "../../../store/memory-file.ts"
import {
  isRoot,
  type Recorder,
  Recorder as Recording,
  type Write,
} from "../../../store/recorder.ts"
import { LeftOutCheck, LeftOutWitness } from "./checks.ts"
import type { LeftOutInput } from "./left-out-input.ts"
import { firstLoose, lastStep, look, replayed, save, storeOn, withoutTree } from "./recorded.ts"
import { type Finding, findingOf, type Referee, Wrong } from "./referee.ts"

const HALF = 64
const half = ({ at, bytes }: Write): Write => ({ at, bytes: bytes.slice(0, HALF) })
/** `/old` as the mount after the second power cut finds it. Nobody changes it after that. */
const OLD = 1

/** The first writes of `whole`, the last of them perhaps in half. */
function firstOf(
  { steps }: Recorder,
  { writes: count, isHalf }: LeftOutInput,
): readonly (readonly Write[])[] {
  const all = steps.flatMap((writes, step) => writes.map((write) => ({ step, write })))
  const some = all.slice(0, 1 + (count % all.length))
  const { step: end, write: last } = some.at(-1)!
  return Array.from({ length: end + 1 }, (_, step) =>
    some
      .filter((one) => one.step === step)
      .map(({ write }) => (write === last && isHalf && isRoot(write) ? half(write) : write)),
  )
}

/** What came of a write at the power cut, the plainest first. */
const Came = { WHOLE: "whole", NOT: "not", HALF: "half" } as const
type Came = (typeof Came)[keyof typeof Came]
function cameOf(write: Write, isTearing: boolean, referee: Referee): Came {
  if (isTearing && isRoot(write) && referee.pick(5) === 4) return Came.HALF
  return referee.pick(2) === 0 ? Came.WHOLE : Came.NOT
}

/**
 * Cut the power at any moment, with each of the last writes there or not, and look at what the volume is then.
 *
 * At most one root record arrives in half. The format says of a write: "Any 512-byte sector of it may be there, missing or torn
 * after a crash", and a record fits into one sector. But the power goes once, and then the disk is in the middle of one sector.
 * The store counts on that too, see `isRecordThereFrom`: two halves can leave no record at all. With one half, the volume always
 * has to open.
 */
function cut(file: Recorder, referee: Referee): void {
  const end = lastStep(file) - referee.pick(file.steps.length)
  const sure = firstLoose(end)
  const came: Came[] = []
  const left = new MemoryFile(file.start)
  left.truncate(file.getSize())
  for (const [step, writes] of file.steps.slice(0, end + 1).entries()) {
    for (const write of writes) {
      const how = step < sure ? Came.WHOLE : cameOf(write, !came.includes(Came.HALF), referee)
      came.push(how)
      if (how !== Came.NOT) left.write(how === Came.HALF ? half(write).bytes : write.bytes, write)
    }
  }
  left.flush()
  check(left, referee, `after flush ${end}, the writes came: ${came.join(" ")}`)
}
function check(left: MemoryFile, referee: Referee, detail: string): void {
  referee.checked(LeftOutCheck.OPENS)
  let old: number
  try {
    const store = storeOn(left)
    old = look(store, "/old")
    if (lostSince(store.w) !== undefined) referee.sometimes(LeftOutWitness.TOLD)
  } catch (error) {
    const what = `${(error as Error).message}, ${detail}`
    throw new Wrong({ check: LeftOutCheck.OPENS, cause: "a volume does not open", detail: what })
  }
  referee.checked(LeftOutCheck.KEEPS)
  if (old !== OLD)
    throw new Wrong({
      check: LeftOutCheck.KEEPS,
      cause: "a file is another one that nobody has changed",
      detail: `/old = ${old}, ${detail}`,
    })
}

/**
 * A mount goes back to an older tree, because a node of the newer one is missing after a power cut. From then on, until its
 * own new tree is saved, some root record has to lead to a volume that opens, in every moment.
 */
export function play(input: LeftOutInput, referee: Referee): Promise<Finding | undefined> {
  const whole = new Recording(withoutTree(input.gap).file)
  const first = storeOn(whole)
  if (look(first, "/old") !== OLD) throw new Error("the mount does not go back to the older tree")
  save(first, "/new", 30)
  save(first, "/new", 31)
  const file = replayed(whole, firstOf(whole, input))
  return findingOf(() => {
    if (input.isOpened) goOn(file)
    for (let cuts = input.cuts; cuts > 0; cuts--) cut(file, referee)
  })
}
function goOn(file: Recorder): void {
  const next = storeOn(file)
  save(next, "/new", 40)
  save(next, "/new", 41)
}
