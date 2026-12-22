import { expect, test } from "bun:test"
import { EINTR, SUCCESS } from "../core/control/errno.js"
import { DispatchFlags } from "../core/control/signal-restart.js"
import { EVENTTYPE_FD_READ, EVENTTYPE_FD_WRITE } from "../core/wasi/constants.js"
import { changeSignalMask, signalBit, SignalMaskHow } from "../proc/signals.js"
import { TTY_OUTPUT_CAP } from "../proc/tty/table.js"
import { Signal } from "../proc/types.js"
import { compare, SleepShell, SleepTerminal } from "./sleep-semantics-fixture.js"
import { IDLE_MS, SleepGuest } from "./sleep-wait-guest.js"

const INTERRUPT = signalBit(Signal.SIGINT)
const OTHER_GROUP = 101

test("a poll wakes for a whole line, not for part of one, and leaves it to be read", () => {
  const { log, sleeps } = compare((pty, shell) => {
    pty.steps.push(
      () => pty.type("a"),
      () => pty.type("\n"),
    )
    shell.poll()
    shell.read()
  })
  expect(log).toEqual(["poll 0 count 1 mask 0", 'read "a\\n"', "queued 0"])
  expect(sleeps).toBe(1)
})

test("VMIN=0 VTIME=0 does not make an empty terminal ready to a poll", () => {
  const { log } = compare((pty, shell) => {
    pty.steps.push(
      () => pty.raw(0, 0),
      () => pty.type("a"),
    )
    shell.poll()
    expect(pty.queued).toBe(1)
  })
  expect(log).toEqual(["poll 0 count 1 mask 0", "queued 1"])
})

test("a background poll sends no SIGTTIN and reports input or a hangup", () => {
  for (const hangup of [false, true]) {
    const { log } = compare((pty, shell) => {
      pty.steps.push(
        () => pty.foreground(OTHER_GROUP),
        () => (hangup ? pty.hangup() : pty.type("a\n")),
      )
      shell.poll()
    })
    expect(log).toEqual(["poll 0 count 1 mask 0", `queued ${hangup ? 0 : 2}`])
  }
})

for (const flags of [DispatchFlags.RAN, DispatchFlags.RAN | DispatchFlags.SA_RESTART]) {
  test(`a signal only the temporary mask lets in ends the sleep, flags ${flags}`, () => {
    const { log } = compare((pty, shell) => {
      shell.on(Signal.SIGINT)
      shell.onHandler = () => flags
      changeSignalMask(shell.signals.signalState, SignalMaskHow.SETMASK, INTERRUPT)
      pty.steps.push(() => shell.deliver(Signal.SIGINT))
      shell.poll(0n)
    })
    expect(log).toEqual([
      `handler ${Signal.SIGINT} count 0 mask 0`,
      `poll ${-EINTR} count 0 mask ${INTERRUPT}`,
      "queued 0",
    ])
  })
}

test("a signal the temporary mask blocks waits for the poll to return", () => {
  const { log, sleeps } = compare((pty, shell) => {
    shell.on(Signal.SIGINT)
    pty.steps.push(
      () => shell.deliver(Signal.SIGINT),
      () => pty.type("a\n"),
    )
    shell.poll(INTERRUPT)
  })
  expect(log).toEqual([
    `handler ${Signal.SIGINT} count 1 mask 0`,
    "poll 0 count 1 mask 0",
    "queued 2",
  ])
  expect(sleeps).toBe(1)
})

for (const types of [[EVENTTYPE_FD_WRITE], [EVENTTYPE_FD_READ, EVENTTYPE_FD_WRITE]]) {
  test(`a poll for ${types.length} interests with POLLOUT stays awake and sees output drain`, () => {
    const pty = new SleepTerminal(true)
    const shell = new SleepShell(pty)
    shell.watch(types)
    const full = new Uint8Array(TTY_OUTPUT_CAP).fill(65)
    pty.tty.write(shell.identity, shell.endpointId, full, true)
    expect(shell.terminal.readiness().writable).toBe(false)
    pty.steps.push(() => pty.output(TTY_OUTPUT_CAP))
    expect(shell.poll()).toBe(SUCCESS)
    expect(shell.eventType).toBe(EVENTTYPE_FD_WRITE)
    expect(pty.log).toEqual(["poll 0 count 1 mask 0"])
    expect(pty.queued).toBe(0)
    expect(shell.sleepCount + shell.refusals).toBe(0)
  })
}

test("an unrelated wake leaves the poll its original idle deadline", () => {
  const guest = new SleepGuest()
  guest.onWait = (ms) => {
    guest.now += Math.min(ms, IDLE_MS / 2)
    guest.publish(false)
  }
  guest.poll()
  expect(guest.waits).toEqual([IDLE_MS, IDLE_MS / 2])
  expect(guest.tokens).toEqual([0])
})

for (const wait of ["read", "poll"] as const) {
  test(`pressure after the ${wait} sampled its park word is seen before it parks`, () => {
    const pty = new SleepTerminal(true)
    const shell = new SleepShell(pty)
    shell.pressure = false
    shell.onCheck = () => {
      if (shell.control.waitingSince() === undefined) return
      shell.onCheck = () => {}
      shell.press()
    }
    pty.steps.push(() => pty.type("a\n"))
    expect(shell[wait]()).toBe(SUCCESS)
    expect(shell.sleepCount).toBe(1)
    // The clock moves only when a wait runs to its idle deadline.
    expect(pty.now).toBe(0n)
  })

  test(`an idle ${wait} sleeps at its own deadline without any pressure`, () => {
    const pty = new SleepTerminal(true)
    const shell = new SleepShell(pty)
    shell.pressure = false
    pty.steps.push(() => pty.type("a\n"))
    expect(shell[wait]()).toBe(SUCCESS)
    expect(shell.sleepCount).toBe(1)
    expect(pty.now).toBe(BigInt(IDLE_MS) * 1_000_000n)
  })
}
