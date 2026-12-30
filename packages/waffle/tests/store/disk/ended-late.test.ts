/**
 * After a clear a page ends its disk Worker, and Chromium lets an ended Worker go on for up to two seconds. One that was only slow in its
 * last save knows nothing of the clear.
 */
import { afterAll, expect, test } from "bun:test"
import { fileState, letGo, setFileState } from "../../../store/disk/disk-hold.ts"
import { FileState } from "../../../kernel/tables/store.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import { type Day, liveDay, LoopFile } from "../disk-day.ts"
import { put } from "../one-value.ts"

await chooseForFile(afterAll)

const MOST_MS = 10_000

/** The page notices the clear while the disk Worker is in a flush. */
class SlowFile extends LoopFile {
  whileFlushing: () => void = () => {}
  override flush(): void {
    super.flush()
    this.whileFlushing()
  }
}

test("a disk Worker that goes on after the page has noticed a clear doesn't say that its file is saved and closed", async () => {
  const file = new SlowFile()
  await liveDay(file, function* ({ store, w }: Day): Generator<number, void> {
    file.whileFlushing = () => setFileState(w, FileState.CLEARED)
    expect(put(store, "/a", 1)).toBeGreaterThan(0)
    letGo(w)
    for (let ms = 0; !file.isLost; ms++) {
      if (ms > MOST_MS) throw new Error("the file is never closed")
      yield 1
    }
    expect(fileState(w)).toBe(FileState.CLEARED)
  })
})
