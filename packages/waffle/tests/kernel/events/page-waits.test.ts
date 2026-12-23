/** A page that nobody sees looks by itself only rarely, so that no late timer holds up its messages. */
import { expect, test } from "bun:test"
import { changeOrLook, lookLater } from "../../../kernel/events/page-waits.ts"

const LOOK_MS = 5
/** Many looks of a page that is seen. */
const LONG_MS = 100
class Shown extends EventTarget {
  hidden = false
  turn(hidden: boolean): void {
    this.hidden = hidden
    this.dispatchEvent(new Event("visibilitychange"))
  }
}
const word = (): Int32Array => new Int32Array(new SharedArrayBuffer(4))
const later = (ms: number): Promise<string> => Bun.sleep(ms).then(() => "nothing")

test("a page that is seen looks after its time", async () => {
  await changeOrLook(word(), 0, 0, LOOK_MS, new Shown())
})
test("a hidden page sets no timer that is due soon", async () => {
  const page = new Shown()
  page.turn(true)
  const looked = changeOrLook(word(), 0, 0, LOOK_MS, page).then(() => "looked")
  expect(await Promise.race([looked, later(LONG_MS)])).toBe("nothing")
  page.turn(false)
  expect(await looked).toBe("looked")
})
test("a hidden page hears of a change at once", async () => {
  const page = new Shown(),
    words = word()
  page.turn(true)
  const heard = changeOrLook(words, 0, 0, LOOK_MS, page)
  Atomics.store(words, 0, 1)
  Atomics.notify(words, 0)
  await heard
})
test("a look that was stopped does not come when the page is seen again", async () => {
  const page = new Shown()
  let looks = 0
  page.turn(true)
  lookLater(() => looks++, LOOK_MS, page)()
  page.turn(false)
  await Bun.sleep(LONG_MS)
  expect(looks).toBe(0)
})
