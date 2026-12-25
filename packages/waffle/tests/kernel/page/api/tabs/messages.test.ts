/** What a tab understands of what another one says. Any version of this code may be the other one. */
import { expect, test } from "bun:test"
import { Phase, readMessage, Say } from "../../../../../kernel/page/api/tabs/messages.ts"

const MINE = 4
const HERE = { kind: Say.Here, rev: MINE, leaderId: "a", phase: Phase.Ready }
const SHOW = { kind: Say.Show, rev: MINE, leaderId: "a", viewer: "b-1" }

test("a question and an answer of the same version", () => {
  expect(readMessage({ kind: Say.Probe, rev: MINE }, MINE)).toEqual({ kind: Say.Probe, rev: MINE })
  expect(readMessage(HERE, MINE)).toEqual({ ...HERE, published: undefined, isServing: false })
  const published = { count: 2, state: { windows: [1, null] } }
  const all = { ...HERE, published, isServing: true }
  expect(readMessage(all, MINE)).toEqual(all)
})
test.each([MINE, 2])("a leader of version %i says which runtime it has", (rev) => {
  const lifeIn = (life: unknown): unknown => {
    const message = readMessage({ ...HERE, rev, life }, MINE)
    return message?.kind === Say.Here && message.life
  }
  expect(lifeIn("page-1")).toBe("page-1")
  expect([lifeIn(7), lifeIn("")]).toEqual([undefined, undefined])
})
test("a view asks its leader for terminals, in the same version", () => {
  expect(readMessage(SHOW, MINE)).toEqual(SHOW)
})
test.each([
  ["no message", undefined],
  ["null", null],
  ["a text", "here"],
  ["nothing in it", {}],
  ["no version", { kind: Say.Probe }],
  ["a version that is a text", { kind: Say.Probe, rev: "4" }],
  ["another kind", { kind: "ending", rev: MINE, leaderId: "a" }],
  ["a leader without a name", { ...HERE, leaderId: undefined }],
  ["a leader with an empty name", { ...HERE, leaderId: "" }],
  ["another phase", { ...HERE, phase: "ending" }],
  ["no phase", { ...HERE, phase: undefined }],
  ["a view of another version", { ...SHOW, rev: 3 }],
  ["a view without a name", { ...SHOW, viewer: undefined }],
  ["a view of nobody", { ...SHOW, leaderId: undefined }],
])("%s is nothing", (_, data) => {
  expect(readMessage(data, MINE)).toBeUndefined()
})
test("of another version it understands only who leads", () => {
  const other = { ...HERE, rev: 2, phase: "ending", published: { count: 1, state: 1 } }
  expect(readMessage(other, MINE)).toEqual({ kind: Say.Here, rev: 2, leaderId: "a" })
})
test("a state without a number is none", () => {
  expect(readMessage({ ...HERE, published: { state: 1 } }, MINE)).toEqual({
    ...HERE,
    published: undefined,
    isServing: false,
  })
})
