import { expect, test } from "bun:test"
import { graphicsSessionOwner, registerSession } from "../browser/display/eligibility.js"
import type { RuntimeDisplay } from "../browser/display/owner.js"

const noLaunch = () => {
  throw new Error("nothing opens the display")
}

/** A display that, like the real one, ends its sessions itself. */
function openSession() {
  const lifetime = new AbortController()
  const display = { lifetime } as unknown as RuntimeDisplay & { lifetime: AbortController }
  return { display, lifetime, session: registerSession(display, lifetime.signal, noLaunch) }
}

test("a session of an ended display starts revoked", () => {
  const { display, lifetime } = openSession()
  lifetime.abort()
  const late = registerSession(display, lifetime.signal, noLaunch)
  expect(() => graphicsSessionOwner(late, display)).toThrow("Revoked graphics session")
})
