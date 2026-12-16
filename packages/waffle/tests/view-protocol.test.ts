import { expect, test } from "bun:test"
import {
  decodeLeaderMessage,
  decodeViewerMessage,
  ViewMessageKind,
} from "../vfs/ownership/view-protocol.js"
import { ViewRevokeReason } from "../vfs/ownership/view-revoke.js"
import { ScrollbackRing } from "../vfs/ownership/terminal-share.js"

const bytes = new TextEncoder().encode("ls\n")

test("viewer messages decode with their fields, and anything else is ignored", () => {
  const valid = [
    { kind: ViewMessageKind.Ready, rev: 1, viewerId: "v" },
    { kind: ViewMessageKind.Input, term: "t", gen: 1, bytes },
    { kind: ViewMessageKind.Resize, term: "t", gen: 1, cols: 80, rows: 24 },
    { kind: ViewMessageKind.Credit, term: "t", gen: 2, bytes: 0 },
    { kind: ViewMessageKind.Detach },
    { kind: ViewMessageKind.Detach, term: "t", gen: 1 },
  ]
  for (const message of valid) expect(decodeViewerMessage(message)).toEqual(message)
  // A detach whose terminal fields came through as `undefined` detaches the whole view.
  const whole = decodeViewerMessage({
    kind: ViewMessageKind.Detach,
    term: undefined,
    gen: undefined,
  })
  expect(whole).toEqual({ kind: ViewMessageKind.Detach })
  expect(whole && "term" in whole).toBe(false)
  const invalid: unknown[] = [
    null,
    "ready",
    { kind: "toString" },
    { kind: ViewMessageKind.Init, terminals: [], surfaces: [] },
    { kind: ViewMessageKind.Input, term: "t", gen: 1, bytes: "ls" },
    { kind: ViewMessageKind.Input, term: "", gen: 1, bytes },
    // Every message about one terminal names which copy of it the viewer means.
    { kind: ViewMessageKind.Input, term: "t", bytes },
    { kind: ViewMessageKind.Credit, term: "t", gen: -1, bytes: 1 },
    { kind: ViewMessageKind.Detach, term: "t" },
    { kind: ViewMessageKind.Detach, gen: 1 },
    { kind: ViewMessageKind.Resize, term: "t", gen: 1, cols: 0, rows: 24 },
    { kind: ViewMessageKind.Resize, term: "t", gen: 1, cols: 80, rows: 70_000 },
    { kind: ViewMessageKind.Credit, term: "t", gen: 1, bytes: -1 },
    { kind: ViewMessageKind.Credit, term: "t", gen: 1, bytes: 1.5 },
    { kind: ViewMessageKind.Ready, rev: 1, viewerId: "" },
  ]
  for (const message of invalid) expect(decodeViewerMessage(message)).toBeUndefined()
})

test("leader messages decode with their fields, and anything else is ignored", () => {
  const terminal = { id: "t", gen: 1, title: "console", writable: true }
  const valid = [
    { kind: ViewMessageKind.Init, terminals: [terminal], surfaces: [{ id: "s" }], state: null },
    { kind: ViewMessageKind.TerminalAdded, terminal },
    { kind: ViewMessageKind.TerminalRemoved, term: "t" },
    { kind: ViewMessageKind.Reset, term: "t", snapshot: bytes },
    { kind: ViewMessageKind.Output, term: "t", bytes },
    { kind: ViewMessageKind.InputAck, term: "t", bytes: 3 },
    { kind: ViewMessageKind.State, state: { open: 2 } },
    { kind: ViewMessageKind.Revoked, reason: ViewRevokeReason.Parked, message: "" },
  ]
  for (const message of valid) expect(decodeLeaderMessage(message)).toBe(message)
  const invalid: unknown[] = [
    { kind: ViewMessageKind.Init, terminals: [{ id: "t" }], surfaces: [] },
    { kind: ViewMessageKind.Init, terminals: [], surfaces: [{}] },
    { kind: ViewMessageKind.TerminalAdded, terminal: { ...terminal, writable: "yes" } },
    { kind: ViewMessageKind.TerminalAdded, terminal: { id: "t", title: "", writable: true } },
    { kind: ViewMessageKind.Reset, term: "t", snapshot: [1] },
    { kind: ViewMessageKind.State },
    { kind: ViewMessageKind.Revoked, reason: "bored", message: "" },
    { kind: ViewMessageKind.Credit, term: "t", bytes: 1 },
  ]
  for (const message of invalid) expect(decodeLeaderMessage(message)).toBeUndefined()
})

test("the scrollback keeps its last bytes, and once it dropped some starts after a line feed", () => {
  const text = (ring: ScrollbackRing) => new TextDecoder().decode(ring.snapshot())
  const encode = (value: string) => new TextEncoder().encode(value)
  const ring = new ScrollbackRing(16)
  ring.append(encode("$ ls\n"))
  ring.append(encode("a b"))
  expect(text(ring)).toBe("$ ls\na b")
  ring.append(encode("\nc d e f\ng"))
  // "$ ls\na b\nc d e f\ng" keeps its last 16 bytes: "ls\na b\nc d e f\ng", cut after "ls\n".
  expect(text(ring)).toBe("a b\nc d e f\ng")
  ring.append(encode("x".repeat(40)))
  expect(text(ring)).toBe("")
  ring.append(encode("\nnew"))
  expect(text(ring)).toBe("new")
})
