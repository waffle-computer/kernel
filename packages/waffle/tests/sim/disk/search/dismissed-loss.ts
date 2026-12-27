import { Gap } from "./left-out-input.ts"
import {
  afterGap,
  endings,
  firstLoose,
  lastStep,
  look,
  replayed,
  save,
  storeOn,
  tabOn,
  withoutTree,
} from "./recorded.ts"
import { stillOpens } from "./torn-mark.ts"
import type { MemoryFile } from "../../../store/memory-file.ts"
import { Recorder } from "../../../store/recorder.ts"

/** Of the tab in which somebody says that they know of the loss. */
const SAVES = 2
const STARTS: Readonly<Record<string, () => MemoryFile>> = {
  "a commit is missing": () => afterGap(Gap.COMMIT),
  "contents of the last commit are missing": () => afterGap(Gap.CONTENTS),
  "a commit is missing, and one record is without its tree": () => withoutTree(Gap.COMMIT).file,
}

/**
 * Something is missing, so the first tab writes a new tree and a record that leads there. It is gone after any of its writes. In
 * the next one a person says that they know of the loss, which changes the root record, and it saves. Then a power cut
 * takes any one of the last flushes, and the volume still opens. The new tree can be in that flush, while the record is there.
 */
export function dismissedLoss(): void {
  for (const [name, start] of Object.entries(STARTS)) {
    const old = look(storeOn(new Recorder(start())), "/old")
    const whole = new Recorder(start())
    save(storeOn(whole), "/new", 30)
    for (const [count, file] of endings(whole).entries())
      for (let saves = 0; saves < SAVES; saves++)
        nextTab(file, old, saves, `${name}, and the first tab ended after ${count} writes`)
  }
}
/** The person says it after so many saves of this tab. */
function nextTab(before: Recorder, old: number, saves: number, what: string): void {
  const file = replayed(before, before.steps)
  const from = lastStep(file)
  const { store, disk } = tabOn(file)
  for (let i = 0; i < SAVES; i++) {
    if (i === saves) disk.forgetLoss()
    save(store, "/new", 40 + i)
  }
  for (let end = from; end <= lastStep(file); end++)
    for (let missing = firstLoose(end); missing <= end; missing++) {
      const left = file.after((step) => step <= end && step !== missing)
      const when = `${what}, ${saves} saves before the loss was known, of ${end} flushes ${missing} is missing`
      stillOpens(left, old, when)
    }
}
