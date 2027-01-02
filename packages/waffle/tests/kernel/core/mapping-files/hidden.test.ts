/** What the page's calls on mapped files need in a tab that nobody looks at. None of them may wait for a timer. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { Hand } from "../../../../../../lab/combined/core/cases.ts"
import { Busy } from "../../../../kernel/shared-memory/calls.ts"
import { chooseForFile } from "../../scene.ts"
import { HiddenPage } from "../../page/hidden-page.ts"
import { CREATE } from "../disk-volume.ts"
import { File, PATH } from "../mapping-pages/file.ts"
import { resize } from "../programs.ts"
import { Aside, calls, errnoOf, filled } from "./aside.ts"
import { coldFile, evict, HOME, PAGE, PART, REST, SIZE } from "./shared.ts"

await chooseForFile(afterAll)
/** Longer than the page looks by itself before it waits for somebody. */
const USED_MS = 30
/** More than three looks can fill: one fills 4 MiB. Each of its pages is a hole, so the disk is asked for nothing. */
const LONG = 14 * 1024 * 1024

let hidden: HiddenPage | undefined
afterEach(() => {
  hidden?.end()
  hidden = undefined
})
const hide = (): HiddenPage => (hidden = new HiddenPage())

for (const [name, call] of Object.entries(calls))
  test(`a ${name} goes on as soon as nobody uses the part any more`, async () => {
    const a = await Aside.withOther()
    const file = await a.open()
    a.file.busy(Busy.Take)
    const page = hide()
    const answer = errnoOf(call(file))
    await Bun.sleep(USED_MS)
    a.file.busy(Busy.Release)
    expect(await page.secondsFor(() => answer)).toBe(0)
    expect(await answer).toBe(0)
    a.file.free()
  })

test("a read goes on as soon as the buffer is there", async () => {
  const a = await Aside.withOther()
  const file = await a.open()
  a.isHere = false
  const page = hide()
  const into = new Uint8Array(4)
  const read = file.read(into, 0n)
  await Bun.sleep(USED_MS)
  a.isHere = true
  a.arrival.resolve(0)
  expect(await page.secondsFor(() => read)).toBe(0)
  expect(into).toEqual(filled(4, HOME))
  a.file.free()
})

test("a read fills a part whose contents are only on the disk", async () => {
  const { file, volume } = coldFile()
  const a = new Aside(file)
  const disk = setInterval(() => volume.disk.serveLoads(), 1)
  try {
    const opened = await a.open()
    evict(volume)
    const page = hide()
    const into = new Uint8Array(SIZE)
    expect(await page.secondsFor(() => opened.read(into, 0n))).toBe(0)
    const text = new TextDecoder().decode(into)
    expect(text.slice(5 * PAGE, 5 * PAGE + 4)).toBe("cold")
    expect(text.slice(PART, PART + REST.length)).toBe(REST)
  } finally {
    clearInterval(disk)
  }
  a.file.free()
})

test("a read fills a long part and waits for nobody between two looks", async () => {
  const h = new Hand(false)
  const fd = h.open(PATH, CREATE)
  expect(resize(h, fd, LONG)).toBe(0)
  const a = new Aside(new File(h, fd, LONG))
  const opened = await a.open()
  const page = hide()
  const into = filled(4, HOME)
  expect(await page.secondsFor(() => opened.read(into, 0n))).toBe(0)
  expect(into).toEqual(filled(4, 0))
  a.file.free()
})
