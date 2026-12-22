import { expect, test } from "bun:test"
import { nameOf, TINY } from "./content.ts"
import { ExpectedWorkspaces, Presence } from "./expected-workspaces.ts"

const NAME = "workspace 1"
const ID = "the first"

/** One tab makes a workspace, and another one lists it before the create answers. */
function listedEarly() {
  const expected = new ExpectedWorkspaces()
  expected.creating(NAME)
  expect(expected.listed({ id: ID, name: NAME })).toBe(true)
  return { expected, workspace: expected.all[0]! }
}

test("a file written before the create answers is still expected after it", () => {
  const { expected, workspace } = listedEarly()
  workspace.write("a", TINY).promised()
  const created = expected.created(NAME, ID)
  expect(created.presence).toBe(Presence.THERE)
  expect(created.mismatch({ a: nameOf(TINY) })).toBeUndefined()
  expect(created.mismatch({})).toBeDefined()
})

test("a late answer brings back no workspace that was removed or cleared", () => {
  const { expected, workspace } = listedEarly()
  workspace.doubt()
  expect(expected.created(NAME, ID).presence).toBe(Presence.UNKNOWN)
  workspace.presence = Presence.GONE
  expect(expected.created(NAME, ID).presence).toBe(Presence.GONE)

  const cleared = listedEarly()
  cleared.expected.cleared()
  expect(cleared.expected.created(NAME, ID).presence).toBe(Presence.UNKNOWN)
})
