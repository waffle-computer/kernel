import { expect, test } from "bun:test"
import { EIO, SUCCESS } from "../core/control/errno.js"
import { SLEEP_YIELD_RC } from "../core/control/sleep.js"
import { Signal } from "../proc/types.js"
import { SleepShell, SleepTerminal } from "./sleep-semantics-fixture.js"
import { Mem, SleepGuest } from "./sleep-wait-guest.js"

const SECOND_PID = 101
const JOB = 102

/** Two processes of one session on one terminal. Awake they share a group. */
function pair() {
  const pty = new SleepTerminal(true)
  const first = new SleepShell(pty)
  const second = new SleepShell(pty, SECOND_PID, first.pid)
  second.join(first.pgid)
  return { pty, first, second }
}

function asleep(shell: SleepShell): number {
  expect(shell.tryRead()).toBe(SLEEP_YIELD_RC)
  const id = shell.commit()
  if (id === undefined) throw new Error("the owner refused the sleep")
  return id
}

test("two sleepers on one terminal wake together and each line goes to one of them", () => {
  const { pty, first, second } = pair()
  const firstSleep = asleep(first)
  const secondSleep = asleep(second)
  pty.type("a\n")
  expect([first.wakes, second.wakes]).toEqual([true, true])
  second.wake(secondSleep)
  expect(second.read()).toBe(SUCCESS)
  // The line is gone. The other one waits again, asleep, for the next.
  first.wake(firstSleep)
  pty.steps.push(() => pty.type("b\n"))
  expect(first.read()).toBe(SUCCESS)
  expect(pty.log).toEqual(['read "a\\n"', 'read "b\\n"'])
  expect(first.sleepCount).toBe(2)
  expect(pty.queued).toBe(0)
})

test("hangup gives the partial bytes to the first sleeper and an error to the second", () => {
  const { pty, first, second } = pair()
  pty.raw(4, 0)
  const firstSleep = asleep(first)
  const secondSleep = asleep(second)
  pty.type("ab")
  expect([first.wakes, second.wakes]).toEqual([false, false])
  pty.hangup()
  second.wake(secondSleep)
  expect(second.read()).toBe(-EIO)
  first.wake(firstSleep)
  expect(first.read()).toBe(SUCCESS)
  expect(first.text).toBe("ab")
  expect(second.read()).toBe(SUCCESS)
  expect(second.count).toBe(0)
})

test("a background group of sleepers is stopped by one SIGTTIN and continues as a group", () => {
  const { pty, first, second } = pair()
  const firstSleep = asleep(first)
  asleep(second)
  pty.foreground(JOB)
  expect(pty.log).toEqual(["SIGTTIN"])
  expect([first.stopped, second.stopped]).toEqual([true, true])
  pty.type("a\n")
  expect([first.wakes, second.wakes]).toEqual([false, false])
  pty.foreground(first.pgid)
  first.deliver(Signal.SIGCONT)
  second.deliver(Signal.SIGCONT)
  expect([first.wakes, second.wakes]).toEqual([true, true])
  first.wake(firstSleep)
  expect(first.read()).toBe(SUCCESS)
  expect(pty.log).toEqual(["SIGTTIN", 'read "a\\n"'])
})

test("a refused sleep keeps the timer that its parked read had started", () => {
  const pty = new SleepTerminal(true)
  const shell = new SleepShell(pty)
  pty.raw(4, 0)
  // A peer switches to a timed read, which no sleep may hold, and the first byte starts its timer.
  shell.onArmed = () => {
    pty.raw(4, 5)
    pty.type("a")
  }
  shell.onYield = () => pty.advance(300)
  pty.steps.push(
    () => pty.advance(199),
    () => pty.advance(1),
  )
  expect(shell.read()).toBe(SUCCESS)
  expect(shell.text).toBe("a")
  expect(pty.steps).toEqual([])
  expect([shell.sleepCount, shell.refusals]).toEqual([0, 1])
})

test("input between the yield and the reservation is read without a sleep", () => {
  const pty = new SleepTerminal(true)
  const shell = new SleepShell(pty)
  shell.onYield = () => pty.type("a\n")
  expect(shell.read()).toBe(SUCCESS)
  expect(shell.text).toBe("a\n")
  expect([shell.sleepCount, shell.refusals]).toEqual([0, 1])
})

test("pressure on a read the owner completes without parking it yields nothing", () => {
  const guest = new SleepGuest()
  let request = 0
  guest.onAdvertise = () => {
    request = guest.claim()
    guest.pressure()
  }
  guest.onWait = () => guest.complete(request, 2, [80, 81])
  expect(guest.read()).toBe(SUCCESS)
  expect(guest.count).toBe(2)
  expect(guest.view.getUint8(Mem.FIRST)).toBe(80)
  expect(guest.tokens).toEqual([])
  expect(guest.waits).toHaveLength(1)
  expect(guest.frames).toHaveLength(1)
  guest.lane.checkIdle()
})
