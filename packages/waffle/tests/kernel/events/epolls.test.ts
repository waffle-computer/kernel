/** Epolls that others wait for: which of their watches have news. */
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test"
import { addedTo } from "../../../kernel/core-install.ts"
import { setShared } from "../../../store/clock.ts"
import { Access, P, WOULD_BLOCK } from "../../../kernel/tables/layout.ts"
import { Ctl, TimerClock } from "../../../kernel/tables/events.ts"
import { Ready } from "../../../kernel/tables/process.ts"
import { makeWorld, newTask, USERS } from "../world.ts"
import { Core } from "../core/builds.ts"
import { chooseForFile } from "../scene.ts"
import { auditEpolls } from "../audit/epolls.ts"

// This tries objects and calls that only the core in TypeScript has. The file goes with that one.
await chooseForFile(afterAll, Core.TYPESCRIPT)

afterEach(() => {
  mock.restore()
  setShared(performance.timeOrigin)
})

function setUp() {
  const world = makeWorld()
  const { kernel } = world
  const { events, epolls, timers } = addedTo(kernel)
  const { slot } = newTask(world, USERS[0]!)
  const count = new Uint8Array(8)
  const newEvent = (): number => events.create(slot, 0, false, true, false)
  const newEpoll = (): number => epolls.create(slot, false)
  const watch = (epoll: number, fd: number): number =>
    epolls.control(slot, epoll, Ctl.ADD, fd, Ready.In, fd, 0)
  const add = (event: number): void => {
    new DataView(count.buffer).setBigUint64(0, 1n, true)
    expect(events.write(slot, kernel.file(slot, event), true, count)).toBe(count.length)
  }
  const take = (event: number): void =>
    void expect(events.read(slot, kernel.file(slot, event), true, count)).toBe(count.length)
  const copyOf = (fd: number): number => kernel.dup(slot, fd, 0, false, false)
  const poll = (fds: readonly number[], now = true): number =>
    kernel.poll(slot, fds.map(toRead), now)
  return { kernel, timers, slot, newEvent, newEpoll, watch, add, take, copyOf, poll }
}
const toRead = (fd: number) => ({ fd, want: Access.Read, revents: 0 })

test("very many watches lose their news at once, and each has some again", () => {
  const COPIES = 250
  const { kernel, slot, newEvent, newEpoll, watch, add, take, copyOf, poll } = setUp()
  const counters = [newEvent(), newEvent(), newEvent(), newEvent()]
  const both = [newEpoll(), newEpoll()]
  for (const counter of counters) {
    const all = [counter].concat(Array.from({ length: COPIES - 1 }, () => copyOf(counter)))
    for (const epoll of both) for (const fd of all) expect(watch(epoll, fd)).toBe(0)
  }
  for (const counter of counters) add(counter)
  expect(poll(both)).toBe(both.length)
  for (const counter of counters) take(counter)
  expect(poll(both)).toBe(0)
  expect(auditEpolls(kernel)).toEqual([])
  for (const counter of counters) {
    expect(poll(both, false)).toBe(WOULD_BLOCK)
    const before = kernel.proc(slot, P.Wake)
    add(counter)
    expect(kernel.proc(slot, P.Wake)).not.toBe(before)
    expect(poll(both)).toBe(both.length)
    take(counter)
  }
  expect(poll(both)).toBe(0)
  expect(auditEpolls(kernel)).toEqual([])
})

test("a timer is due for all of one poll or for none of it", () => {
  const STEP_MS = 1000
  const { timers, kernel, slot, newEpoll, watch, copyOf, poll } = setUp()
  const timer = timers.create(slot, TimerClock.MONOTONIC, true, false)
  const inner = newEpoll()
  expect(watch(inner, timer)).toBe(0)
  const fds = [timer, inner, copyOf(timer), copyOf(inner), timer, inner]
  // Its time comes while the first poll asks for it: the clock goes on each time.
  const setting = { left: 0, period: 0 }
  timers.settime(kernel.file(slot, timer), 4.5 * STEP_MS, false, 0, setting)
  const ask = timers.readiness.bind(timers)
  let looks = 0
  spyOn(timers, "readiness").mockImplementation((file, want) => {
    setShared(performance.timeOrigin + ++looks * STEP_MS)
    return ask(file, want)
  })
  expect(poll(fds)).toBe(0)
  expect(looks).toBeGreaterThan(4)
  expect(poll(fds)).toBe(fds.length)
})
