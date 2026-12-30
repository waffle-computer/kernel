/** How the page takes output and hands over keys, step by step, with a kernel that does only what a test says. */
import { expect, test } from "bun:test"
import { Screens, type Tables, type Watching } from "../../../../../kernel/terminals/screen.ts"
import { Typed } from "../../../../../kernel/terminals/typed.ts"
import { G } from "../../../../../kernel/tables/layout.ts"

const [FIRST, SECOND] = [3, 5]
const PIECE = 32_768

/** Has the output that a test puts there, and notes what is typed. */
class PlayedKernel implements Tables, Watching {
  readonly kernel = { words: new Int32Array(new SharedArrayBuffer(G.ScreenWake * 4 + 4)) }
  readonly output = new Map<number, Uint8Array[]>()
  readonly keys: number[] = []
  /** The page has noticed that something changed. */
  notice = (): void => {}

  print(terminal: number, ...pieces: readonly Uint8Array[]): void {
    this.output.set(terminal, (this.output.get(terminal) ?? []).concat(pieces))
    Atomics.or(this.kernel.words, G.Screens, 1 << terminal)
  }
  look(terminal: number, into: Uint8Array): number {
    const piece = this.output.get(terminal)?.shift()
    if (piece) into.set(piece)
    return piece?.length ?? 0
  }
  type(_terminal: number, bytes: Uint8Array): number {
    this.keys.push(...bytes)
    return bytes.length
  }
  watch(_at: number, look: () => void): () => void {
    this.notice = look
    return () => (this.notice = () => {})
  }
  isLeft = (): boolean => false
  askEnd(): void {}
  askSize(): void {}
  serveNotes(): void {}
  sooner(): void {}
}
const start = () => {
  const kernel = new PlayedKernel()
  return { kernel, screens: new Screens(kernel, kernel) }
}

test("output that was read stays as it was when more comes", async () => {
  const { kernel, screens } = start()
  const screen = screens.attach(FIRST, new Typed())
  kernel.print(FIRST, Uint8Array.of(1, 1), Uint8Array.of(2, 2))
  const pieces = [await screen.read(), await screen.read()]
  expect(pieces).toEqual([Uint8Array.of(1, 1), Uint8Array.of(2, 2)])
})
test("whoever reads one terminal takes no news from another one", async () => {
  const { kernel, screens } = start()
  const busy = screens.attach(FIRST, new Typed())
  const quiet = screens.attach(SECOND, new Typed())
  const read = quiet.read()
  kernel.print(SECOND, Uint8Array.of(2))
  kernel.print(FIRST, Uint8Array.of(1))
  // Before the page has noticed what the second one printed.
  expect(await busy.read()).toEqual(Uint8Array.of(1))
  kernel.notice()
  expect(await Promise.race([read, Bun.sleep(1000)])).toEqual(Uint8Array.of(2))
})
test("a program that leaves while the page looks ends the output all the same", async () => {
  const { kernel, screens } = start()
  const screen = screens.attach(FIRST, new Typed(), true)
  let isGone = false
  kernel.isLeft = () => {
    const answer = isGone
    // Another Worker can do this between any two steps of the page.
    if (!isGone) kernel.print(FIRST)
    isGone = true
    return answer
  }
  const read = screen.read().then(() => "over")
  kernel.notice()
  expect(await Promise.race([read, Bun.sleep(1000)])).toBe("over")
})
test("room for the rest of a paste that comes while the page looks is used all the same", async () => {
  const { kernel, screens } = start()
  const typed = new Typed()
  typed.add(Uint8Array.of(1, 2, 3))
  const typeAll = kernel.type.bind(kernel)
  kernel.type = () => 0
  const screen = screens.attach(FIRST, typed)
  void screen.read()
  kernel.print(FIRST)
  kernel.type = () => {
    // Another Worker takes keys right after this. The terminal's bit is set already, so nobody tells the page again.
    kernel.type = typeAll
    kernel.print(FIRST)
    return 0
  }
  kernel.notice()
  await Bun.sleep(0)
  expect(kernel.keys).toEqual([1, 2, 3])
  screen.leave()
})
test("a key is in the kernel at once", () => {
  const { kernel, screens } = start()
  const typed = new Typed()
  const screen = screens.attach(FIRST, typed)
  typed.add(Uint8Array.of(7))
  screen.typed()
  expect(kernel.keys).toEqual([7])
})
test("output without an end leaves the page time for other things", async () => {
  const { kernel, screens } = start()
  const screen = screens.attach(FIRST, new Typed())
  const piece = new Uint8Array(PIECE)
  let isOther = false
  setTimeout(() => (isOther = true), 0)
  for (let turn = 0; turn < 10_000 && !isOther; turn++) {
    kernel.print(FIRST, piece)
    await screen.read()
  }
  expect(isOther).toBe(true)
})
test("the page watches nothing once its last terminal is closed", () => {
  const { kernel, screens } = start()
  const all = [FIRST, SECOND].map((terminal) => screens.attach(terminal, new Typed()))
  const watching = kernel.notice
  for (const screen of all) screen.close()
  expect(kernel.notice).not.toBe(watching)
})
