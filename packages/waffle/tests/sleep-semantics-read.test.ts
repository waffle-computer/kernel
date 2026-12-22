import { expect, test } from "bun:test"
import { EINTR, EIO, SUCCESS } from "../core/control/errno.js"
import { DispatchFlags } from "../core/control/signal-restart.js"
import { changeSignalMask, signalBit, SignalDisposition, SignalMaskHow } from "../proc/signals.js"
import { Signal } from "../proc/types.js"
import { compare, SleepShell, SleepTerminal } from "./sleep-semantics-fixture.js"

const OTHER_GROUP = 101
const RESTART = DispatchFlags.RAN | DispatchFlags.SA_RESTART

function sleeper() {
  const pty = new SleepTerminal(true)
  return { pty, shell: new SleepShell(pty) }
}

test("two reads across two sleeps each return their own line", () => {
  const { log, sleeps } = compare((pty, shell) => {
    pty.steps.push(
      () => pty.type("a"),
      () => pty.type("\n"),
      () => pty.type("bcdef\n"),
    )
    for (let line = 0; line < 3; line++) shell.read()
  })
  expect(log).toEqual(['read "a\\n"', 'read "bcde"', 'read "f\\n"', "queued 0"])
  expect(sleeps).toBe(2)
})

for (const max of [2, 8]) {
  test(`VMIN=4 with room for ${max} bytes is ready at the smaller of the two`, () => {
    const { log } = compare((pty, shell) => {
      pty.raw(4, 0)
      const keys = "abcd".slice(0, max)
      for (const key of keys) pty.steps.push(() => pty.type(key))
      shell.read(max)
    })
    expect(log).toEqual([`read "${"abcd".slice(0, max)}"`, "queued 0"])
  })
}

test("VMIN=4 VTIME=5 counts its timeout from the last byte and returns the partial read", () => {
  const { log } = compare((pty, shell) => {
    pty.steps.push(
      () => pty.raw(4, 5),
      () => pty.advance(3000),
      () => pty.type("a"),
      () => pty.advance(400),
      () => pty.type("b"),
      () => pty.advance(499),
      () => pty.advance(1),
    )
    shell.read()
    expect(pty.now).toBe(3_900_000_000n)
  })
  expect(log).toEqual(['read "ab"', "queued 0"])
})

test("VMIN=4 VTIME=5 returns at once when the last byte arrives in time", () => {
  const { log } = compare((pty, shell) => {
    pty.steps.push(
      () => pty.raw(4, 5),
      () => pty.type("abc"),
      () => pty.advance(499),
      () => pty.type("def"),
    )
    shell.read()
  })
  expect(log).toEqual(['read "abcd"', "queued 2"])
})

for (const time of [0, 5]) {
  test(`a peer that sets VMIN=0 VTIME=${time} ends the read with no bytes`, () => {
    const { log } = compare((pty, shell) => {
      pty.steps.push(() => pty.raw(0, time))
      if (time) pty.steps.push(() => pty.advance(time * 100))
      shell.read()
    })
    expect(log).toEqual(['read ""', "queued 0"])
  })
}

for (const { name, settings, typed, first } of [
  { name: "a raw read with bytes below VMIN", settings: [4, 0], typed: "ab", first: 'read "ab"' },
  { name: "a timed raw read", settings: [4, 5], typed: "ab", first: 'read "ab"' },
  { name: "an empty raw read", settings: [4, 0], typed: "", first: `read ${-EIO}` },
  { name: "an empty line read", settings: undefined, typed: "", first: `read ${-EIO}` },
] as const) {
  test(`hangup ends ${name} as if it had stayed parked, then reads end of file`, () => {
    const { log } = compare((pty, shell) => {
      if (settings) pty.steps.push(() => pty.raw(settings[0], settings[1]))
      pty.steps.push(
        () => pty.type(typed),
        () => pty.hangup(),
      )
      shell.read()
      shell.read()
    })
    expect(log).toEqual([first, 'read ""', "queued 0"])
  })
}

test("a caught hangup runs its handler once, after the bytes the reader was owed", () => {
  const { pty, shell } = sleeper()
  shell.on(Signal.SIGHUP)
  pty.steps.push(
    () => pty.raw(4, 0),
    () => pty.type("ab"),
    () => pty.hangup(),
  )
  expect(shell.read()).toBe(SUCCESS)
  expect(pty.log).toEqual([`handler ${Signal.SIGHUP} count 2 mask 0`, 'read "ab"'])
  expect(shell.sleepCount).toBeGreaterThan(0)
})

for (const { name, flags, result } of [
  { name: "without SA_RESTART", flags: DispatchFlags.RAN, result: `read ${-EINTR}` },
  { name: "with SA_RESTART", flags: RESTART, result: 'read "a\\n"' },
  {
    name: "with SA_RESTART under cancellation",
    flags: RESTART | DispatchFlags.NO_RESTART,
    result: `read ${-EINTR}`,
  },
]) {
  test(`a caught signal ${name} ends the read as it ends a parked one`, () => {
    const { log } = compare((pty, shell) => {
      shell.on(Signal.SIGINT)
      shell.onHandler = () => {
        if (result === 'read "a\\n"') pty.steps.push(() => pty.type("a\n"))
        return flags
      }
      pty.steps.push(() => shell.deliver(Signal.SIGINT))
      shell.read()
    })
    expect(log).toEqual([`handler ${Signal.SIGINT} count 0 mask 0`, result, "queued 0"])
  })
}

test("a signal and a line that arrive together give up neither", () => {
  for (const signalFirst of [false, true]) {
    const { pty, shell } = sleeper()
    shell.on(Signal.SIGINT)
    pty.steps.push(() => {
      if (signalFirst) shell.deliver(Signal.SIGINT)
      pty.type("a\n")
      if (!signalFirst) shell.deliver(Signal.SIGINT)
    })
    expect(shell.read()).toBe(SUCCESS)
    expect(pty.log).toEqual([`handler ${Signal.SIGINT} count 2 mask 0`, 'read "a\\n"'])
    expect(shell.sleepCount).toBe(1)
  }
})

test("a blocked signal stays pending through the sleep and the read", () => {
  const { log } = compare((pty, shell) => {
    shell.on(Signal.SIGINT)
    const { signalState } = shell.signals
    changeSignalMask(signalState, SignalMaskHow.BLOCK, signalBit(Signal.SIGINT))
    pty.steps.push(
      () => shell.deliver(Signal.SIGINT),
      () => pty.type("a\n"),
    )
    shell.read()
    expect(shell.interrupted).toBe(false)
    changeSignalMask(signalState, SignalMaskHow.UNBLOCK, signalBit(Signal.SIGINT))
    expect(shell.interrupted).toBe(true)
  })
  expect(log).toEqual(['read "a\\n"', "queued 0"])
})

for (const restart of [false, true]) {
  test(`a background read runs its SIGTTIN handler once with SA_RESTART=${restart}`, () => {
    const { log } = compare((pty, shell) => {
      shell.on(Signal.SIGTTIN)
      shell.onHandler = () => {
        if (!restart) return DispatchFlags.RAN
        pty.foreground(shell.pgid)
        pty.steps.push(() => pty.type("a\n"))
        return RESTART
      }
      pty.steps.push(() => pty.foreground(OTHER_GROUP))
      shell.read()
    })
    expect(log).toEqual([
      "SIGTTIN",
      `handler ${Signal.SIGTTIN} count 0 mask 0`,
      restart ? 'read "a\\n"' : `read ${-EINTR}`,
      "queued 0",
    ])
  })
}

test("a background read stops in place by default and takes no input until continued", () => {
  const { log, sleeps } = compare((pty, shell) => {
    pty.steps.push(
      () => pty.foreground(OTHER_GROUP),
      () => pty.type("a\n"),
      () => {
        pty.foreground(shell.pgid)
        shell.deliver(Signal.SIGCONT)
      },
    )
    shell.read()
  })
  expect(log).toEqual(["SIGTTIN", 'read "a\\n"', "queued 0"])
  expect(sleeps).toBe(1)
})

for (const { name, prepare } of [
  {
    name: "ignores SIGTTIN",
    prepare: (_pty: SleepTerminal, shell: SleepShell) =>
      shell.on(Signal.SIGTTIN, SignalDisposition.IGNORE),
  },
  {
    name: "blocks SIGTTIN",
    prepare: (_pty: SleepTerminal, shell: SleepShell) =>
      changeSignalMask(shell.signals.signalState, SignalMaskHow.BLOCK, signalBit(Signal.SIGTTIN)),
  },
  {
    name: "is orphaned",
    prepare: (pty: SleepTerminal) => {
      pty.orphaned = true
    },
  },
]) {
  test(`a background read whose group ${name} fails without a signal`, () => {
    const { log } = compare((pty, shell) => {
      prepare(pty, shell)
      pty.steps.push(() => pty.foreground(OTHER_GROUP))
      shell.read()
    })
    expect(log).toEqual([`read ${-EIO}`, "queued 0"])
  })
}

test("losing the foreground between wake and grant leaves the line for the restarted read", () => {
  const { pty, shell } = sleeper()
  shell.on(Signal.SIGTTIN)
  shell.onWaking = () => {
    shell.onWaking = () => {}
    pty.foreground(OTHER_GROUP)
  }
  shell.onHandler = () => {
    expect(pty.queued).toBe(2)
    pty.foreground(shell.pgid)
    return RESTART
  }
  pty.steps.push(() => pty.type("a\n"))
  expect(shell.read()).toBe(SUCCESS)
  expect(pty.log).toEqual(["SIGTTIN", `handler ${Signal.SIGTTIN} count 0 mask 0`, 'read "a\\n"'])
})

test("an interrupted sleeper leaves the bytes of a hung-up terminal to the next reader", () => {
  const { log } = compare((pty, shell) => {
    shell.on(Signal.SIGINT)
    pty.steps.push(() => shell.deliver(Signal.SIGINT))
    shell.read()
    // A timed raw read never sleeps, so it takes the ordinary path.
    pty.raw(4, 5)
    pty.steps.push(
      () => pty.type("ab"),
      () => pty.hangup(),
    )
    shell.read()
  })
  expect(log.slice(1)).toEqual([`read ${-EINTR}`, 'read "ab"', "queued 0"])
})

test("an interrupted sleeper leaves the bytes of a hung-up terminal to another process", () => {
  const { pty, shell } = sleeper()
  shell.on(Signal.SIGINT)
  pty.steps.push(() => shell.deliver(Signal.SIGINT))
  expect(shell.read()).toBe(-EINTR)
  const child = new SleepShell(pty, OTHER_GROUP, shell.pid)
  pty.foreground(child.pgid)
  pty.raw(4, 5)
  pty.steps.push(
    () => pty.type("ab"),
    () => pty.hangup(),
  )
  expect(child.read()).toBe(SUCCESS)
  expect(child.text).toBe("ab")
})
