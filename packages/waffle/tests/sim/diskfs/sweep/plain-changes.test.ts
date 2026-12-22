import { expect, test } from "bun:test"
import { ChangeKind, changeInPlace, changesIn, withChange } from "./plain-changes.js"

const ANSWER = { seq: 3n, flags: { done: true }, bytes: new Uint8Array([1, 2]), missing: undefined }

test("every value of an answer can be wrong, and every change makes a difference", () => {
  const changes = changesIn(ANSWER)
  expect(new Set(changes.map(({ path }) => path.join(".")))).toEqual(
    new Set(["seq", "flags", "flags.done", "bytes"]),
  )
  for (const change of changes) expect(withChange(ANSWER, change)).not.toEqual(ANSWER)
})

test("a change that would leave the value as it is, is left out", () => {
  expect(changesIn(0n).map(({ kind }) => kind)).not.toContain(ChangeKind.ZERO)
  expect(changesIn(new Uint8Array())).toEqual([{ path: [], kind: ChangeKind.LONGER }])
  expect(changesIn([])).toEqual([])
})

test("a changed copy leaves what it was made from alone", () => {
  const bytes = { path: ["bytes"], kind: ChangeKind.FIRST_BYTE }
  expect(withChange(ANSWER, bytes)).toMatchObject({ bytes: new Uint8Array([0, 2]) })
  expect(ANSWER.bytes).toEqual(new Uint8Array([1, 2]))
})

test("a change in place reaches whoever holds the same bytes", () => {
  const bytes = new Uint8Array([1, 2])
  const request = { name: bytes, size: 4 }
  changeInPlace([request], { path: ["0", "name"], kind: ChangeKind.FIRST_BYTE })
  changeInPlace([request], { path: ["0", "size"], kind: ChangeKind.HIGHER })
  changeInPlace([bytes], { path: ["0"], kind: ChangeKind.FIRST_BYTE })
  expect(request).toEqual({ name: new Uint8Array([1, 2]), size: 5 })
  expect(request.name).toBe(bytes)
})
