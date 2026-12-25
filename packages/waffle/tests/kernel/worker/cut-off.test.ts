/**
 * A call of a program that is cut off in the middle of a change. The program ends by it, also one that catches all that can be
 * caught, and nothing of the call is left: others get the lock at once, and the next call finds nothing that this one has noted.
 */
import { expect } from "bun:test"
import { DASH, ENV, run, sh } from "../../../kernel/worker/driver.ts"
import { whenStepped } from "../../../kernel/worker/stepped.ts"
import type { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { bootReleased } from "../check.ts"
import { afterSteps, Files, Mishap, P, PAGE, ProcState, STEP_PAGES, Waiter } from "../core.ts"
import { Core, coreNamed } from "../core/builds.ts"
import { testReleased } from "../program-tests.ts"
import { broken } from "../world.ts"
import { catching, EMPTIES, FRESH, MAKES, type Round, ROUNDS, STARTS } from "./catching.ts"

/** The build that a page gets has no place where it could be cut off. */
const canStop = coreNamed(process.env.LAB_CORE) !== Core.RUST
const test = canStop ? testReleased : testReleased.skip

test("a program that traps with the lock has given it back before anything else happens", async () => {
  /** Who had the lock when the Worker said that a program had failed. */
  const holders: number[] = []
  const host = await bootReleased({
    stepped: true,
    diagnostic: () => void holders.push(host.kernel.mutex.holder),
  })
  const { kernel } = host
  let traps = 0
  const trap = afterSteps(0, Mishap.TRAP, kernel.words, kernel.worker, () => {
    whenStepped(undefined)
    traps++
  })
  whenStepped(() => {
    if (kernel.mutex.held()) trap()
  })
  await sh(host, "cat /dev/null")
  expect(traps).toBe(1)
  expect(holders).toEqual([0])
  expect((await sh(host, "echo went on")).out).toBe("went on\n")
  expect(kernel.audit()).toEqual([])
})

const PROGRAM = "/work/catching"
/** What a program ends with that has broken down, as one that traps does. */
const BROKEN = { code: 1, signal: 0 }
/** Calls that are cut off at one step after the other. */
const STEPS = 24
async function put(host: SuspendHost, round: Round): Promise<void> {
  await host.files.put(PROGRAM, catching(round, false), 0o755)
}
/** Runs the program, and calls `onReady` when it is about to make its first call. */
const runIt = (host: SuspendHost, onReady: () => void): ReturnType<typeof run> =>
  run(host, {
    argv: [DASH, "-c", `exec ${PROGRAM}`],
    env: ENV,
    cwd: "/work",
    stdout: onReady,
    stderr: () => {},
  })

for (const [name, round] of Object.entries(ROUNDS))
  test(`a program that ${name} ends by an error in a call, and nobody waits for its lock`, async () => {
    const host = await bootReleased({ stepped: true })
    const { kernel } = host
    await put(host, round)
    let held = 0
    for (let step = 0; step < STEPS; step++) {
      const mishap = afterSteps(step, Mishap.ERROR, kernel.words, kernel.worker, () => {
        whenStepped(undefined)
        held += Number(kernel.mutex.held())
      })
      const ended = await runIt(host, () => whenStepped(mishap))
      expect([step, ended]).toEqual([step, BROKEN])
      expect(kernel.mutex.holder).toBe(0)
    }
    expect(held).toBeGreaterThan(0)
    expect((await sh(host, "echo went on")).out).toBe("went on\n")
    expect(kernel.audit()).toEqual([])
  })

const fault = (): never => {
  throw new TypeError("a fault")
}
testReleased("what a call that broke down has noted does not count for the next one", async () => {
  const host = await bootReleased()
  const { calls, files, kernel } = host
  await put(host, MAKES)
  const SOMEBODY = 7
  const { mkdir } = calls
  calls.mkdir = () => {
    calls.mkdir = mkdir
    files.begin()
    files.waiter = calls.halfOpen = SOMEBODY
    return fault()
  }
  expect(await runIt(host, () => {})).toEqual(BROKEN)
  expect([kernel.mutex.holder, files.waiter, calls.halfOpen]).toEqual([0, Waiter.NOBODY, 0])
  expect(kernel.audit()).toEqual([])
})

testReleased("a call that breaks down between two steps no longer keeps the file", async () => {
  const host = await bootReleased()
  const { files, kernel } = host
  await put(host, EMPTIES)
  await host.files.put(`/${FRESH}`, new Uint8Array(2 * STEP_PAGES * PAGE), 0o666)
  const kept = (): number => files.orphansOf(kernel.worker).length
  const before = kept()
  let during = 0
  const { emptyRest } = files
  files.emptyRest = () => {
    files.emptyRest = emptyRest
    files.pauseStep()
    during = kept()
    files.begin()
    return fault()
  }
  expect(await runIt(host, () => {})).toEqual(BROKEN)
  expect([kernel.mutex.holder, during, kept()]).toEqual([0, before + 1, before])
  expect(kernel.audit()).toEqual([])
})

/** Files whose change breaks down before one of the words that it writes. */
class Breaking extends Files {
  /** So many words are written before that. */
  left = Infinity
  protected override set(address: number, value: number): void {
    if (this.left-- === 0) return fault()
    super.set(address, value)
  }
}
/** So many words a program writes that makes a directory, removes it, and begins again. */
const WORDS = 30
testReleased("a call that is cut off before any word of its change leaves no mark", async () => {
  const host = await bootReleased({ Files: Breaking })
  await put(host, MAKES)
  const files = host.files as Breaking
  for (let step = 0; step < WORDS; step++) {
    const ended = await run(host, {
      // Its end closes this file, and that is the next change of files here.
      argv: [DASH, "-c", `exec ${PROGRAM} 5<${PROGRAM}`],
      env: ENV,
      cwd: "/work",
      stdout: () => void (files.left = step),
      stderr: () => {},
    })
    expect([step, ended, broken(host)]).toEqual([step, BROKEN, []])
  }
  expect((await sh(host, "echo went on")).out).toBe("went on\n")
})

/** Where the start of a child breaks down: before its file actions, and in one of them. */
const BREAKS: Readonly<Record<string, (host: SuspendHost, fault: () => never) => void>> = {
  "its signals are set": ({ calls }, fault) => {
    const { setSignalMask } = calls
    calls.setSignalMask = () => {
      calls.setSignalMask = setSignalMask
      return fault()
    }
  },
  "it goes to its directory": ({ calls }, fault) => {
    const { chdir } = calls
    calls.chdir = () => {
      calls.chdir = chdir
      return fault()
    }
  },
}
const processes = ({ kernel }: SuspendHost): number =>
  Array.from({ length: kernel.procHigh }, (_, slot) => kernel.proc(slot, P.State)).filter(
    (state) => state !== ProcState.Free,
  ).length
for (const [name, breakIn] of Object.entries(BREAKS))
  testReleased(`a child is gone when its parent's call breaks down while ${name}`, async () => {
    const host = await bootReleased()
    await put(host, STARTS)
    const before = processes(host)
    let during = 0
    breakIn(host, () => {
      during = processes(host)
      host.files.begin()
      return fault()
    })
    expect(await runIt(host, () => {})).toEqual(BROKEN)
    // The one that has started the program, the program and its child.
    expect([during - before, processes(host) - before]).toEqual([3, 0])
    expect([host.kernel.mutex.holder, host.calls.caller]).toEqual([0, undefined])
    expect(host.kernel.audit()).toEqual([])
  })
