import { expect, test } from "bun:test"
import { EINTR, EIO, SUCCESS } from "../core/control/errno.js"
import { DispatchFlags } from "../core/control/signal-restart.js"
import { Signal } from "../proc/types.js"
import { SleepShell, SleepTerminal } from "./sleep-semantics-fixture.js"

const CHILD = 101
const LINE = "ab\n"
const RESTART = DispatchFlags.RAN | DispatchFlags.SA_RESTART

type Interrupt = (pty: SleepTerminal, shell: SleepShell) => void
/** Where the first reader waits when its signal arrives. */
const interrupts: Readonly<Record<string, Interrupt>> = {
  asleep: (pty, shell) => pty.steps.push(() => shell.deliver(Signal.SIGINT)),
  parked: (_pty, shell) => {
    shell.onArmed = () => shell.deliver(Signal.SIGINT)
  },
}

type Leave = (shell: SleepShell) => void
/** How the first reader's call ends without its bytes. */
const exits: Readonly<Record<string, Leave>> = {
  "returned EINTR": (shell) => expect(shell.read()).toBe(-EINTR),
  "left through its handler": (shell) => {
    const jump = new Error("longjmp")
    shell.onHandler = () => {
      throw jump
    }
    expect(() => shell.read()).toThrow(jump)
  },
}

type Second = (pty: SleepTerminal, child: SleepShell) => void
/** Where the second reader waits when the terminal hangs up behind its line. */
const seconds: Readonly<Record<string, Second>> = {
  parked: (pty, child) => {
    child.eligible = () => false
    pty.steps.push(() => {
      pty.type(LINE)
      pty.hangup()
    })
  },
  waking: (pty, child) => {
    child.onWaking = () => pty.hangup()
    pty.steps.push(() => pty.type(LINE))
  },
}

function interrupted(interrupt: Interrupt) {
  const pty = new SleepTerminal(true)
  const first = new SleepShell(pty)
  first.on(Signal.SIGINT)
  interrupt(pty, first)
  return { pty, first }
}

function foregroundChild(pty: SleepTerminal, first: SleepShell) {
  const child = new SleepShell(pty, CHILD, first.pid)
  pty.foreground(child.pgid)
  return child
}

for (const [from, interrupt] of Object.entries(interrupts))
  for (const [exit, leave] of Object.entries(exits))
    for (const [state, second] of Object.entries(seconds))
      test(`a reader ${from} that ${exit} leaves the last line to a ${state} reader`, () => {
        const { pty, first } = interrupted(interrupt)
        leave(first)
        const child = foregroundChild(pty, first)
        second(pty, child)
        expect(child.read()).toBe(SUCCESS)
        expect(child.text).toBe(LINE)
        expect(pty.tty.parkedWaiterCount).toBe(0)
      })

test("a read that SA_RESTART starts again keeps its claim on the last line", () => {
  const { pty, first } = interrupted(interrupts.asleep!)
  first.onHandler = () => {
    pty.type(LINE)
    pty.hangup()
    return RESTART
  }
  expect(first.read()).toBe(SUCCESS)
  expect(first.text).toBe(LINE)
  expect(pty.tty.parkedWaiterCount).toBe(0)
})

for (const [from, interrupt] of Object.entries(interrupts))
  test(`a reader ${from} whose handler still runs leaves the last line to a waking reader`, () => {
    const { pty, first } = interrupted(interrupt)
    const child = new SleepShell(pty, CHILD, first.pid)
    first.onHandler = () => {
      pty.foreground(child.pgid)
      seconds.waking!(pty, child)
      expect(child.read()).toBe(SUCCESS)
      expect(child.text).toBe(LINE)
      return DispatchFlags.RAN
    }
    expect(first.read()).toBe(-EINTR)
  })

/** The session leader sleeps, one line wakes it, and the terminal closes before it asks again. */
function lastLineGoesTo(pty: SleepTerminal, leader: SleepShell) {
  pty.foreground(leader.pgid)
  leader.onWaking = () => pty.hangup()
  pty.steps.unshift(() => pty.type(LINE))
  expect(leader.read()).toBe(SUCCESS)
  expect(leader.text).toBe(LINE)
}

function leaderAndChild() {
  const pty = new SleepTerminal(true)
  const leader = new SleepShell(pty)
  const child = foregroundChild(pty, leader)
  return { pty, leader, child }
}

test("a reader that caught SIGTTIN leaves the last line to the foreground while its handler runs", () => {
  const { pty, leader, child } = leaderAndChild()
  child.on(Signal.SIGTTIN)
  pty.steps.push(() => pty.foreground(leader.pgid))
  child.onHandler = () => {
    lastLineGoesTo(pty, leader)
    return DispatchFlags.RAN
  }
  expect(child.read()).toBe(-EINTR)
})

test("a reader woken by its move to the background leaves the last line to the foreground", () => {
  const { pty, leader, child } = leaderAndChild()
  child.on(Signal.SIGTTIN)
  pty.steps.push(() => pty.foreground(leader.pgid))
  child.onWaking = () => lastLineGoesTo(pty, leader)
  expect(child.read()).toBe(-EIO)
})

test("a reader woken by a signal leaves the last line to the reader that the line woke", () => {
  const { pty, leader, child } = leaderAndChild()
  child.on(Signal.SIGINT)
  pty.steps.push(() => child.deliver(Signal.SIGINT))
  child.onWaking = () => lastLineGoesTo(pty, leader)
  expect(child.read()).toBe(-EIO)
})

test("a stopped reader that still sleeps leaves the last line to the foreground", () => {
  const { pty, leader, child } = leaderAndChild()
  pty.steps.push(
    () => pty.foreground(leader.pgid),
    () => lastLineGoesTo(pty, leader),
    () => child.deliver(Signal.SIGCONT),
  )
  expect(child.read()).toBe(-EIO)
})
