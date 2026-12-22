import { expect, test } from "bun:test"
import {
  graphicsSessionOwner,
  registerSession,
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

test("a page can be freed while a command still has its graphics session", async () => {
  const pages = Array.from({ length: 10 }, () => {
    const { display, session } = openSession()
    startCommand(session, display)
    return new WeakRef(display)
  })
  const kept = () => pages.filter((page) => page.deref() !== undefined).length
  // The collector reads the stack conservatively, so a stale slot may keep one of them.
  await collectGarbage(() => kept() <= 1, 3_000)
  expect(kept()).toBeLessThanOrEqual(1)
})

test("the end of the display ends its sessions and their commands with its reason", () => {
  const { display, lifetime, session } = openSession()
  const owner = graphicsSessionOwner(session, display)
  const command = startCommand(session, display)
  const reason = new Error("display gone")
  lifetime.abort(reason)
  expect(owner.signal.reason).toBe(reason)
  expect(command.signal.aborted).toBe(true)
  expect(() => graphicsSessionOwner(session, display)).toThrow("Revoked graphics session")
})

test("a revoked session ends its commands and leaves the display's other sessions alone", () => {
  const { display, lifetime, session } = openSession()
  const other = registerSession(display, lifetime.signal, noLaunch)
  const command = startCommand(session, display)
  session.revoke()
  expect(command.signal.aborted).toBe(true)
  expect(lifetime.signal.aborted).toBe(false)
  expect(graphicsSessionOwner(other, display).signal.aborted).toBe(false)
})

test("a session of an ended display starts revoked", () => {
  const { display, lifetime } = openSession()
  lifetime.abort()
  const late = registerSession(display, lifetime.signal, noLaunch)
  expect(() => graphicsSessionOwner(late, display)).toThrow("Revoked graphics session")
})
