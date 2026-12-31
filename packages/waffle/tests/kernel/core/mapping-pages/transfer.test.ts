import "../../../../kernel/core-install.ts"
import { afterAll, expect, test } from "bun:test"
import { Hand } from "../../../../../../lab/combined/core/cases.ts"
import { EAGAIN, EIO, ENOSPC } from "../../../../core/control/errno.ts"
import { Answer } from "../../../../kernel/core/shared-numbers.ts"
import { Busy, Pages, PartState } from "../../../../kernel/shared-memory/calls.ts"
import { PageProgress, PageTransfer } from "../../../../kernel/shared-memory/pages/transfer.ts"
import { DISK_OWNER, PAGE_OWNER } from "../../../../kernel/tables/layout.ts"
import { Head, PAGE } from "../../../../kernel/tables/store.ts"
import { Core } from "../builds.ts"
import { CREATE, pagesOf, Volume } from "../disk-volume.ts"
import { PAGE as WASM_PAGE } from "../mapping-fixture.ts"
import { bytesOf, close, fillText, readAt, resize, writeAt } from "../programs.ts"
import { chooseForFile } from "../../scene.ts"
import { Home, Host } from "../mapping-resize/host.ts"
import { File, finish, heldOff, PATH, PIECE } from "./file.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)
const LARGE = 5 * WASM_PAGE
const HIGH = (1n << 63n) + 9n

function evict({ core, at }: Volume): void {
  for (let i = 0; i < 3; i++) core.letPagesGo(0, at.pages, at.pages)
}

function cold() {
  const volume = new Volume()
  const { h, disk } = volume
  const fd = h.open(PATH, CREATE)
  expect(writeAt(h, fd, PAGE, fillText(h, "cold"))).toBe(0)
  expect(disk.commit()).toBe(0)
  evict(volume)
  expect(pagesOf(volume, PATH)).toEqual([])
  return { file: new File(h, fd), volume }
}

inRust("a short load captures the disk ticket before release and resumes after the prefix", () => {
  const { file, volume } = cold()
  const { program, h, fd, home } = file
  expect(close(h, fd)).toBe(0)
  expect(h.open("/open/reused", CREATE)).toBe(fd)
  home.fill(0xcc)
  const offsets: number[] = []
  const calls = file.observe((_action, first, count, _stamp, call) => {
    if (count) offsets.push(first)
    return call()
  })
  const capture = (caller: number, asked: number) => {
    const ticket = program.api.ask_disk_alone(caller, asked)
    file.busy(Busy.Check)
    expect(caller).toBe(program.caller)
    expect(asked).toBe(0)
    return ticket
  }
  const pass = new PageTransfer({ ...file.options(Pages.Load), calls, capture })
  const answer = pass.step()
  expect(answer).toEqual({ need: 0n })
  if (typeof answer === "number" || !("need" in answer)) throw new Error("Missing ticket")
  file.free()
  expect(file.snapshot(PartState.Ready).filled).toBe(0)
  expect(home[0]).toBe(0)
  expect(home[PAGE]).toBe(0xcc)
  expect(program.api.is_brought_alone(program.caller, answer.need)).toBe(0)
  volume.disk.serveLoads()
  expect(program.api.is_brought_alone(program.caller, answer.need)).toBe(1)
  calls.stage.fill(0xab)
  finish(pass)
  expect(offsets.slice(0, 3)).toEqual([0, 1, 1])
  expect(file.snapshot().filled).toBe(WASM_PAGE / PIECE)
  const expected = new Uint8Array(WASM_PAGE)
  expected.set(new TextEncoder().encode("cold"), PAGE)
  expect(home).toEqual(expected)
  expect(file.marks).toEqual(new BigUint64Array(WASM_PAGE / PIECE))
})

inRust("a failed request and a lost disk both leave the piece unacknowledged", () => {
  const { file } = cold()
  const capture = (): never => {
    throw new Error("capture stopped")
  }
  const pass = new PageTransfer({ ...file.options(Pages.Load), capture })
  expect(() => pass.step()).toThrow("capture stopped")
  file.free()
  file.h.world.store[Head.DISK_GONE] = 1
  expect(pass.step()).toBe(-EIO)
  file.free()
  expect(file.snapshot(PartState.Ready).filled).toBe(0)
})

inRust("the page saves only through live EOF and the disk reloads the committed tail", () => {
  const { file, volume } = cold()
  const { h, fd, page } = file
  const { disk } = volume
  const ino = h.look(PATH).ino
  expect(disk.load(ino, 1, 1)).toBe(0)
  file.run(Pages.Load, page)
  file.run(Pages.Reserve, page)
  file.busy(Busy.Take)
  expect(resize(h, fd, PAGE + 2)).toBe(0)
  Atomics.store(file.brings, 0, 1n)
  file.marks[0] = 1n
  file.home.set([11, 12], PAGE)
  file.home.fill(0, PAGE + 2)
  file.busy(Busy.Release)
  file.run(Pages.Save, page)
  expect(file.snapshot().saved).toBe(1n)
  file.retire()
  expect(h.look(PATH).size).toBe(PAGE + 2)
  expect(disk.commit()).toBe(0)
  evict(volume)
  expect(pagesOf(volume, PATH)).toEqual([])
  expect(disk.load(ino, 1, 1)).toBe(0)
  expect(readAt(h, fd, PAGE, PAGE)).toBe(0)
  expect(bytesOf(h)).toEqual(Uint8Array.of(11, 12))
})

inRust("a missed acknowledgment leaves copied bytes private until another filler publishes", () => {
  const h = new Hand(false)
  const fd = h.open(PATH, CREATE)
  expect(writeAt(h, fd, WASM_PAGE + PIECE - 1, fillText(h, "ab"))).toBe(0)
  const file = new File(h, fd, LARGE, WASM_PAGE)
  const calls = file.observe((_action, first, count, _stamp, call) => {
    if (count !== 0 || first !== PIECE / PAGE) return call()
    expect(file.home[PIECE - 1]).toBe(97)
    return heldOff(h, call)
  })
  const pass = new PageTransfer({ ...file.options(Pages.Load), calls })
  expect(pass.step()).toBe(Answer.BUSY)
  file.free()
  expect(file.snapshot(PartState.Ready).filled).toBe(0)
  const other = new PageTransfer(file.options(Pages.Load, file.page))
  expect(other.step()).toBe(PageProgress.More)
  expect(file.snapshot(PartState.Ready).filled).toBe(16)
  expect(file.home[PIECE]).toBe(98)
  expect(pass.step()).toBe(Answer.DONE)
  expect(file.snapshot().filled).toBe(LARGE / PIECE)
  expect(other.step()).toBe(Answer.DONE)
})

inRust(
  "Busy contention, kernel contention and a replaced local buffer have distinct results",
  () => {
    const file = new File()
    const options = file.options(Pages.Load)
    let delivered = file.buffer
    const current = (id: number) => {
      expect(id).toBe(file.part)
      file.busy(Busy.Check)
      return delivered
    }
    const pass = new PageTransfer({ ...options, current })
    expect(heldOff(file.h, () => pass.step())).toBe(Answer.BUSY)
    file.busy(Busy.Take, file.page)
    expect(pass.step()).toEqual({ holder: PAGE_OWNER + 1 })
    file.busy(Busy.Release, file.page)
    delivered = new SharedArrayBuffer(file.buffer.byteLength)
    file.home.fill(0x55)
    expect(pass.step()).toBe(-EAGAIN)
    file.free()
    expect(file.snapshot(PartState.Ready).filled).toBe(0)
    expect(file.home[0]).toBe(0x55)
    expect(new Uint8Array(delivered)[0]).toBe(0)
  },
)

inRust("a cut and regrowth invalidate a reservation even when the end page is unchanged", () => {
  const h = new Hand(false)
  const fd = h.open(PATH, CREATE)
  const size = 9 * PAGE - 2
  expect(resize(h, fd, size)).toBe(0)
  const file = new File(h, fd, LARGE)
  expect(new PageTransfer(file.options(Pages.Reserve)).step()).toBe(-EAGAIN)
  file.run(Pages.Load)
  const starts: number[] = []
  const stamps: bigint[] = []
  const calls = file.observe((_action, first, count, stamp, call) => {
    starts.push(first)
    stamps.push(stamp)
    expect(count).toBeGreaterThan(0)
    expect(count).toBeLessThanOrEqual(64)
    return call()
  })
  const pass = new PageTransfer({ ...file.options(Pages.Reserve), calls })
  const free = h.head(Head.PAGES_LEFT)
  expect(pass.step()).toBe(PageProgress.More)
  expect(free - h.head(Head.PAGES_LEFT)).toBe(10)
  file.busy(Busy.Take)
  expect(resize(h, fd, PAGE)).toBe(0)
  file.busy(Busy.Release)
  // A longer file takes the steps of `mapping_resize`, which hold the part themselves.
  const home = new Home(h.world.words, file.part, 0, file.buffer)
  expect(Host.of(h.world, new Map([[file.part, home]])).resize(fd, size)).toBe(0)
  calls.stage.fill(0xff)
  finish(pass)
  file.free()
  expect(starts).toEqual([0, 16, 0, 16, 32, 48, 64])
  expect(stamps[0]).toBe(0n)
  expect(stamps[1]).toBeGreaterThan(0n)
  expect(stamps[2]).toBe(0n)
  expect(stamps[3]).not.toBe(stamps[1])
  expect(free - h.head(Head.PAGES_LEFT)).toBe(10)
  expect(h.look(PATH).size).toBe(size)
})

inRust("reservation failure returns ENOSPC and releases Busy without changing the extent", () => {
  const h = new Hand(true)
  h.world.root.mount("/open", 2, 0o777)
  const fd = h.open(PATH, CREATE)
  expect(resize(h, fd, WASM_PAGE)).toBe(0)
  const file = new File(h, fd)
  file.run(Pages.Load)
  const free = h.head(Head.PAGES_LEFT)
  expect(new PageTransfer(file.options(Pages.Reserve)).step()).toBe(-ENOSPC)
  file.free()
  expect(h.head(Head.PAGES_LEFT)).toBe(free)
  expect(h.look(PATH).size).toBe(WASM_PAGE)
})

inRust(
  "a save retries with fresh bytes, skips clean pieces and acknowledges only its starting stamp",
  () => {
    const h = new Hand(false)
    const fd = h.open(PATH, CREATE)
    expect(resize(h, fd, 2 * PIECE + PAGE + 17)).toBe(0)
    const file = new File(h, fd)
    file.run(Pages.Load)
    file.run(Pages.Reserve)
    const { home, marks, brings } = file
    Atomics.store(brings, 0, HIGH)
    marks[0] = HIGH
    marks[2] = HIGH
    home.fill(0x33)
    const saved: number[] = []
    const calls = file.observe((_action, first, count, stamp, call) => {
      expect(stamp).toBe(HIGH)
      saved.push(first)
      if (saved.length === 2) return heldOff(h, call)
      if (saved.length === 3) expect(file.program.calls.stage[0]).toBe(0x44)
      expect(count).toBe(first === WASM_PAGE / PAGE ? 0 : 1)
      return call()
    })
    const pass = new PageTransfer({ ...file.options(Pages.Save), calls })
    expect(pass.step()).toBe(Answer.BUSY)
    file.free()
    expect(file.snapshot().saved).toBe(0n)
    file.busy(Busy.Take)
    marks[0] = Atomics.add(brings, 0, 1n) + 1n
    home.fill(0x44, 0, 2 * PAGE)
    file.busy(Busy.Release)
    calls.stage.fill(0xab)
    finish(pass)
    expect(saved).toEqual([0, 1, 1, 2, 3, 8, 9, 10, 11, 16])
    expect(file.snapshot().saved).toBe(HIGH)
    expect(file.snapshot().brings).toBe(HIGH + 1n)
    file.run(Pages.Save, file.page)
    expect(file.snapshot().saved).toBe(HIGH + 1n)
    file.retire()
    expect(readAt(h, fd, PAGE - 1, 2)).toBe(0)
    expect(bytesOf(h)).toEqual(Uint8Array.of(0x44, 0x44))
    expect(readAt(h, fd, PIECE, 1)).toBe(0)
    expect(bytesOf(h)).toEqual(Uint8Array.of(0))
    expect(readAt(h, fd, 2 * PIECE + PAGE, PAGE)).toBe(0)
    expect(bytesOf(h)).toEqual(new Uint8Array(17).fill(0x33))
  },
)

inRust("a newer save by the disk can finish first without an older pass undoing it", () => {
  const h = new Hand(true)
  const fd = h.open(PATH, CREATE)
  expect(resize(h, fd, PAGE)).toBe(0)
  const file = new File(h, fd, LARGE)
  const disk = file.recipient(DISK_OWNER)
  file.run(Pages.Load)
  Atomics.store(file.brings, 0, 1n)
  file.marks[0] = 1n
  file.home[0] = 9
  const old = new PageTransfer(file.options(Pages.Save))
  expect(old.step()).toBe(PageProgress.More)
  expect(file.snapshot().saved).toBe(0n)
  Atomics.store(file.brings, 0, 2n)
  file.marks[0] = 2n
  file.home[0] = 10
  file.run(Pages.Save, disk)
  expect(old.step()).toBe(Answer.DONE)
  expect(file.snapshot().saved).toBe(2n)
  file.retire()
  expect(readAt(h, fd, 0, 1)).toBe(0)
  expect(bytesOf(h)).toEqual(Uint8Array.of(10))
})
inRust("a sibling keeps the kernel lock through Release without stranding Busy", () => {
  const file = new File()
  const { mutex } = file.h.other.kernel
  let compete = true
  const current = () => {
    if (compete) expect(mutex.tryTake()).toBe(true)
    return file.buffer
  }
  const pass = new PageTransfer({ ...file.options(Pages.Load), current })
  try {
    expect(pass.step()).toBe(Answer.BUSY)
    expect(file.h.world.lockHolder).toBe(file.h.other.kernel.worker + 1)
  } finally {
    mutex.drop()
  }
  file.free()
  expect(file.snapshot(PartState.Ready).filled).toBe(0)
  compete = false
  finish(pass)
  expect(file.snapshot().filled).toBe(4)
  file.free()
})
