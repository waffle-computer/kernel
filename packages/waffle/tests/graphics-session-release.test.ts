import { expect, test } from "bun:test"
import {
  graphicsSessionOwner,
  registerSession,
  sessionEnded,
  type GraphicsSession,
} from "../browser/display/eligibility.js"
import type { RuntimeDisplay } from "../browser/display/owner.js"
import { installCommandGraphics } from "../browser/process-broker/graphics-launch.js"
import type { WorkerProcessTransport } from "../proc/worker-client.js"
import { collectGarbage } from "./collect-garbage.js"

const noLaunch = () => {
  throw new Error("nothing opens the display")
}

/** A display that, like the real one, ends its sessions itself. */
function openSession() {
  const lifetime = new AbortController()
  const display = { lifetime } as unknown as RuntimeDisplay & { lifetime: AbortController }
  return { display, lifetime, session: registerSession(display, lifetime.signal, noLaunch) }
}

function startCommand(session: GraphicsSession, display: RuntimeDisplay) {
  return installCommandGraphics({} as WorkerProcessTransport, session, display)
}

async function expectCollected(kept: () => number): Promise<void> {
  // The collector reads the stack conservatively, so a stale slot may keep one of them.
  await collectGarbage(() => kept() <= 1, 3_000)
  expect(kept()).toBeLessThanOrEqual(1)
}

/** The callbacks added to `signal` from now on that are still there. */
function trackListeners(signal: AbortSignal): ReadonlySet<unknown> {
  const listeners = new Set<unknown>()
  const { addEventListener, removeEventListener } = signal
  signal.addEventListener = ((...args: Parameters<typeof addEventListener>) => {
    listeners.add(args[1])
    addEventListener.apply(signal, args)
  }) as typeof addEventListener
  signal.removeEventListener = ((...args: Parameters<typeof removeEventListener>) => {
    listeners.delete(args[1])
    removeEventListener.apply(signal, args)
  }) as typeof removeEventListener
  return listeners
}

test("a page can be freed while a command still has its graphics session", async () => {
  const pages = Array.from({ length: 10 }, () => {
    const { display, session } = openSession()
    startCommand(session, display)
    return new WeakRef(display)
  })
  await expectCollected(() => pages.filter((page) => page.deref() !== undefined).length)
})

test("a display that goes on keeps no session that was dropped or whose command ended", async () => {
  const { display, lifetime } = openSession()
  const listeners = trackListeners(lifetime.signal)
  const sessions = Array.from({ length: 10 }, (_, index) => {
    const session = registerSession(display, lifetime.signal, noLaunch)
    if (index % 2 === 0) {
      const command = startCommand(session, display)
      expect(listeners.size).toBe(1)
      command.revoke()
    }
    return new WeakRef(session)
  })
  expect(listeners.size).toBe(0)
  await expectCollected(() => sessions.filter((session) => session.deref() !== undefined).length)
  expect(lifetime.signal.aborted).toBe(false)
})

test("the end of the display ends every session before the first command hears of it", () => {
  const { display, lifetime, session } = openSession()
  const other = registerSession(display, lifetime.signal, noLaunch)
  const command = startCommand(session, display)
  const otherCommand = startCommand(other, display)
  let otherEnded = false
  command.signal.addEventListener("abort", () => {
    otherEnded = sessionEnded(otherCommand.session)
    other.revoke()
  })
  lifetime.abort()
  expect(otherEnded).toBe(true)
  expect(command.signal.aborted).toBe(true)
  expect(otherCommand.signal.aborted).toBe(true)
  expect(() => graphicsSessionOwner(session, display)).toThrow("Revoked graphics session")
})

test("a revoked session ends its commands and leaves the display's other sessions alone", () => {
  const { display, lifetime, session } = openSession()
  const other = startCommand(registerSession(display, lifetime.signal, noLaunch), display)
  const command = startCommand(session, display)
  session.revoke()
  expect(command.signal.aborted).toBe(true)
  expect(lifetime.signal.aborted).toBe(false)
  expect(other.signal.aborted).toBe(false)
})

test("a session of an ended display starts revoked", () => {
  const { display, lifetime } = openSession()
  lifetime.abort()
  const late = registerSession(display, lifetime.signal, noLaunch)
  expect(() => graphicsSessionOwner(late, display)).toThrow("Revoked graphics session")
})
