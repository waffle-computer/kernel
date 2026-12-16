import { expect, test } from "bun:test"
import {
  decodePresenceMessage,
  LeaderPhase,
  PRESENCE_REVISION,
  PresenceMessageKind,
} from "../vfs/ownership/presence-protocol.js"

const here = { kind: PresenceMessageKind.Here, rev: PRESENCE_REVISION, leaderId: "a" }

test("a here decodes with its phase, and one from another revision keeps only its leader", () => {
  expect(decodePresenceMessage({ ...here, phase: LeaderPhase.Ready }, PRESENCE_REVISION)).toEqual({
    ...here,
    phase: LeaderPhase.Ready,
  })
  const other = { ...here, rev: PRESENCE_REVISION + 1, phase: "future" }
  expect(decodePresenceMessage(other, PRESENCE_REVISION)).toEqual({ ...here, rev: other.rev })
})

test("messages without an integer revision, a leader or a known phase are ignored", () => {
  const malformed: unknown[] = [
    null,
    "here",
    { ...here, rev: Number.NaN, phase: LeaderPhase.Ready },
    { ...here, rev: 1.5, phase: LeaderPhase.Ready },
    { kind: PresenceMessageKind.Probe, rev: Number.NaN },
    { ...here, leaderId: "", phase: LeaderPhase.Ready },
    { ...here, rev: PRESENCE_REVISION + 1, leaderId: "" },
    { ...here, phase: "future" },
    { ...here, kind: "elect", phase: LeaderPhase.Ready },
  ]
  for (const data of malformed)
    expect(decodePresenceMessage(data, PRESENCE_REVISION)).toBeUndefined()
})
