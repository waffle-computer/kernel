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

test("a view's ready decodes only within this revision and with a viewer id", () => {
  const ready = {
    kind: PresenceMessageKind.Ready,
    rev: PRESENCE_REVISION,
    leaderId: "a",
    viewerId: "v",
  }
  expect(decodePresenceMessage(ready, PRESENCE_REVISION)).toEqual(ready)
  for (const data of [
    { ...ready, rev: PRESENCE_REVISION + 1 },
    { ...ready, viewerId: "" },
    { ...ready, viewerId: 7 },
    { ...ready, leaderId: "" },
  ])
    expect(decodePresenceMessage(data, PRESENCE_REVISION)).toBeUndefined()
})

test("a probe says who asks, and one from another revision is still a probe", () => {
  const probe = { kind: PresenceMessageKind.Probe, rev: PRESENCE_REVISION, from: "a" }
  expect(decodePresenceMessage(probe, PRESENCE_REVISION)).toEqual(probe)
  const other = { kind: PresenceMessageKind.Probe, rev: PRESENCE_REVISION + 1 }
  expect(decodePresenceMessage(other, PRESENCE_REVISION)).toEqual(other)
})

test("an intact decodes only within this revision and with the pages its leader heard", () => {
  const intact = {
    kind: PresenceMessageKind.Intact,
    rev: PRESENCE_REVISION,
    leaderId: "a",
    pages: ["b", "c"],
  }
  expect(decodePresenceMessage(intact, PRESENCE_REVISION)).toEqual(intact)
  for (const data of [
    { ...intact, rev: PRESENCE_REVISION + 1 },
    { ...intact, leaderId: "" },
    { ...intact, pages: undefined },
    { ...intact, pages: "b" },
    { ...intact, pages: ["b", 7] },
  ])
    expect(decodePresenceMessage(data, PRESENCE_REVISION)).toBeUndefined()
})

test("a lost decodes only within this revision and with a leader", () => {
  const lost = { kind: PresenceMessageKind.Lost, rev: PRESENCE_REVISION, leaderId: "a" }
  expect(decodePresenceMessage(lost, PRESENCE_REVISION)).toEqual(lost)
  for (const data of [
    { ...lost, rev: PRESENCE_REVISION + 1 },
    { ...lost, leaderId: "" },
  ])
    expect(decodePresenceMessage(data, PRESENCE_REVISION)).toBeUndefined()
})
