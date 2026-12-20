import { expect, test } from "bun:test"
import { initializeBootstrapClaim, releasesClaimed } from "../core/control/bootstrap-claim.js"
import { Errno } from "../vfs/errno.js"
import { ReplyFlagBit, WORD_REPLY_FLAGS } from "../vfs/transport/lane-layout.js"
import { LaneReleaseSection } from "../vfs/transport/release-section.js"
import { LaneUse } from "../vfs/transport/lane-use.js"

// A stack overflow can cut off a lane's request or the releases of its reply. The lane then takes
// no other request, so nothing can read the late reply as its own.

const overflow = new RangeError("Maximum call stack size exceeded.")
const failure = new Error("the release failed")
const fail = (error: unknown) => () => {
  throw error
}

/** A lane that holds the releases of its last reply. */
function claimedLane() {
  const claim = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  initializeBootstrapClaim(claim)
  const releases = new LaneReleaseSection(claim.buffer)
  const control = new Int32Array(WORD_REPLY_FLAGS + 1)
  control[WORD_REPLY_FLAGS] = ReplyFlagBit.RELEASE_HERE
  releases.claim(control, ReplyFlagBit.RELEASE_HERE)
  expect(releasesClaimed(claim)).toBe(true)
  return { use: new LaneUse(releases), claimed: () => releasesClaimed(claim) }
}

test("a lane takes one request at a time", () => {
  const { use } = claimedLane()
  use.assertFree()
  const first = use.begin()
  expect(() => use.assertFree()).toThrow(expect.objectContaining({ errno: Errno.EBUSY }))
  use.end()
  use.assertFree()
  expect(use.begin()).toBeGreaterThan(first)
})

test("a lane whose releases ran out of stack answers every later request with that overflow", () => {
  const { use, claimed } = claimedLane()
  expect(() => use.runReleases(fail(overflow))).toThrow(overflow)
  expect(() => use.assertFree()).toThrow(overflow)
  use.close()
  // Still open, so the stop of the image knows that the releases are lost.
  expect(claimed()).toBe(true)
})

test("a lane whose releases failed another way is free again", () => {
  const { use, claimed } = claimedLane()
  expect(() => use.runReleases(fail(failure))).toThrow(failure)
  use.assertFree()
  expect(claimed()).toBe(false)
})
