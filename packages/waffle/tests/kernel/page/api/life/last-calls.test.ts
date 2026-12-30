/** How long calls about files still wait once their runtime ends. The clock is played. */
import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { LastCalls } from "../../../../../kernel/page/own/last-calls.ts"
import { letGo, setFileState, takeBack } from "../../../../../store/disk/disk-hold.ts"
import { Errno, isVfsErrnoError } from "../../../../../vfs/errno.ts"
import { FileState } from "../../../../../kernel/tables/store.ts"
import { machineOf } from "./machine.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

const LIMIT_MS = 1000
const DAY_MS = 86_400_000
const DONE = 0
let now = 0
let stopClock = (): void => {}
beforeEach(() => {
  now = 0
  const clock = spyOn(performance, "now").mockImplementation(() => now)
  stopClock = () => clock.mockRestore()
})
afterEach(() => stopClock())

function lastCalls() {
  const { w } = machineOf().files
  const end = new AbortController()
  return { w, end: () => end.abort(), calls: new LastCalls(LIMIT_MS, end.signal) }
}
/** What the next try of a call answers, or why there is none. */
function tryOf(step: () => number): unknown {
  try {
    return step()
  } catch (error) {
    return isVfsErrnoError(error) ? error.errno : error
  }
}
const needsDisk = (): number => DONE
const LOCK = "the lock is taken"
const findsLock = (): never => {
  throw LOCK
}

test("nothing is cut while the runtime goes on", () => {
  const { w, calls } = lastCalls()
  const step = calls.step(w, needsDisk)
  tryOf(step)
  now += DAY_MS
  expect(tryOf(step)).toBe(DONE)
})
test("a call that was open already has its time from the moment when the end begins", () => {
  const { w, calls, end } = lastCalls()
  const step = calls.step(w, needsDisk)
  tryOf(step)
  now += DAY_MS
  end()
  now += LIMIT_MS - 1
  expect(tryOf(step)).toBe(DONE)
  now += 1
  expect(tryOf(step)).toBe(Errno.ECANCELED)
})
test("a slow hook takes no time from the calls that come after it", () => {
  const { w, calls, end } = lastCalls()
  end()
  now += DAY_MS
  const step = calls.step(w, needsDisk)
  tryOf(step)
  now += LIMIT_MS - 1
  expect(tryOf(step)).toBe(DONE)
})
test("once one has waited in vain, the others are tried only once", () => {
  const { w, calls, end } = lastCalls()
  end()
  const first = calls.step(w, findsLock)
  expect(tryOf(first)).toBe(LOCK)
  now += LIMIT_MS
  expect(tryOf(first)).toBe(Errno.ECANCELED)
  const second = calls.step(w, findsLock)
  expect(tryOf(second)).toBe(LOCK)
  expect(tryOf(second)).toBe(Errno.ECANCELED)
})
test("nobody waits for a volume that the page has given away, but everybody does for the lock", () => {
  const { w, calls, end } = lastCalls()
  letGo(w)
  setFileState(w, FileState.CLOSED)
  const forDisk = calls.step(w, needsDisk)
  const forLock = calls.step(w, findsLock)
  tryOf(forDisk)
  tryOf(forLock)
  expect(tryOf(forDisk)).toBe(DONE)
  end()
  expect(tryOf(forDisk)).toBe(Errno.ECANCELED)
  expect(tryOf(forLock)).toBe(LOCK)
})
test("a call that has needed the disk and now finds the lock taken waits for that one", () => {
  const { w, calls, end } = lastCalls()
  let work = needsDisk
  const step = calls.step(w, () => work())
  tryOf(step)
  work = findsLock
  tryOf(step)
  letGo(w)
  setFileState(w, FileState.CLOSED)
  end()
  expect(tryOf(step)).toBe(LOCK)
})
test("a volume that is on its way back is waited for", () => {
  const { w, calls, end } = lastCalls()
  letGo(w)
  setFileState(w, FileState.CLOSED)
  takeBack(w)
  end()
  const step = calls.step(w, needsDisk)
  tryOf(step)
  expect(tryOf(step)).toBe(DONE)
})
