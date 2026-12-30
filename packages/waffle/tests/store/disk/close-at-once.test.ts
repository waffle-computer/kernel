/**
 * WebKit keeps a page that is left for the way back, and stops its Workers within milliseconds. A file that is still open by then, or its
 * lock, keeps every other page out for as long as the browser keeps that one.
 */
import { afterAll, expect, test } from "bun:test"
import { fileState, letGo } from "../../../store/disk/disk-hold.ts"
import { FileState } from "../../../kernel/tables/store.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import { type Day, liveDay, LoopFile } from "../disk-day.ts"
import { put } from "../one-value.ts"

await chooseForFile(afterAll)

const MOST_MS = 10_000

/** Counts how often the disk Worker goes back to its event loop, where the browser can stop it. Every question to the browser does that. */
class TurnedFile extends LoopFile {
  turns = 0
  savedAt = -1
  closedAt = -1
  private readonly timer = setInterval(() => this.turns++, 0)
  private async asked(): Promise<boolean> {
    const { turns } = this
    while (this.turns === turns) await Bun.sleep(1)
    return true
  }
  override isSiteKept(): Promise<boolean> {
    return this.asked()
  }
  override isCurrent(): Promise<boolean> {
    return this.asked()
  }
  override flush(): void {
    super.flush()
    this.savedAt = this.turns
  }
  override close(): void {
    this.closedAt = this.turns
    super.close()
  }
  end(): void {
    clearInterval(this.timer)
  }
}
/** Something is saved for the last time, and then the disk Worker is done with the file. */
function* givenUp({ store, w }: Day): Generator<number, void> {
  expect(put(store, "/a", 1)).toBeGreaterThan(0)
  letGo(w)
  for (let ms = 0; fileState(w) !== FileState.CLOSED; ms++) {
    if (ms > MOST_MS) throw new Error("the file is never closed")
    yield 1
  }
}

test("the file of a page that is left is closed right after its last save, without a question to the browser", async () => {
  const file = new TurnedFile()
  try {
    await liveDay(file, function* (day) {
      yield* givenUp(day)
      expect(day.locks).toEqual(["given"])
    })
  } finally {
    file.end()
  }
  expect(file.savedAt).toBeGreaterThanOrEqual(0)
  expect(file.closedAt).toBe(file.savedAt)
})
