import { expect, test } from "bun:test"
import { EINTR, SUCCESS } from "../core/control/errno.js"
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
