import type { MemoryFile } from "../../../store/memory-file.ts"
import { isRoot, Recorder, type Write } from "../../../store/recorder.ts"
import { FixedCheck } from "./checks.ts"
import { Gap } from "./left-out-input.ts"
import {
  firstLoose,
  lastStep,
  look,
  replayed,
  save,
  settled,
  storeOn,
  withoutTree,
} from "./recorded.ts"
import { fails } from "./referee.ts"

/** So many bytes of a record arrive when the power goes in the middle of its write. */
const HALF = 64
/** Of the last tab: until then it has written its mark, and records in both places. */
const SAVES = 2

/** What the first tab finds. `/old` is the same in all of them, and nobody writes to it any more. */
const STARTS: Readonly<Record<string, () => MemoryFile>> = {
  "a volume without a gap": () => settled().file,
  "a gap, and one record without its tree": () => withoutTree(Gap.COMMIT).file,
  "contents of the last commit are missing, and one record is without its tree": () =>
    withoutTree(Gap.CONTENTS).file,
}

/**
 * A tab is gone after any of its writes, and no power cut comes, so the next one can't know what lies under the newest root
 * record. Then the power goes while that one writes a record. Of this one half arrives, and the last flushes that had returned are
 * missing. The volume still opens.
 */
export function tornMark(): void {
  for (const [name, start] of Object.entries(STARTS)) endsAnywhere(name, start())
}
function endsAnywhere(name: string, start: MemoryFile): void {
  const old = look(storeOn(new Recorder(start)), "/old")
  const whole = new Recorder(start)
  const first = storeOn(whole)
  for (let i = 0; i < SAVES; i++) save(first, "/new", 30 + i)
  const all = whole.steps.flatMap((writes, step) => writes.map((write) => ({ step, write })))
  for (let count = 0; count <= all.length; count++) {
    const steps = Array.from({ length: (all[count - 1]?.step ?? 0) + 1 }, (_, step) =>
      all.slice(0, count).flatMap((one) => (one.step === step ? [one.write] : [])),
    )
    nextTab(replayed(whole, steps), old, `${name}, and the first tab ended after ${count} writes`)
  }
}
function nextTab(file: Recorder, old: number, what: string): void {
  const from = lastStep(file)
  const store = storeOn(file)
  for (let i = 0; i < SAVES; i++) save(store, "/new", 40 + i)
  for (let end = from; end <= lastStep(file); end++)
    for (const record of file.steps[end]!.filter(isRoot)) tornIn(file, end, record, old, what)
}
function tornIn(
  file: Recorder,
  end: number,
  { at, bytes }: Write,
  old: number,
  what: string,
): void {
  const left = file.after((step) => step < firstLoose(end))
  left.write(bytes.subarray(0, HALF), { at })
  left.flush()
  const when = `${what}, and half of a record came before flush ${end}`
  let now: number
  try {
    now = look(storeOn(left), "/old")
  } catch (error) {
    return fails(FixedCheck.SAVED, "a volume does not open", `${(error as Error).message}, ${when}`)
  }
  if (now !== old) fails(FixedCheck.SAVED, "a saved file is another one", `/old = ${now}, ${when}`)
}
