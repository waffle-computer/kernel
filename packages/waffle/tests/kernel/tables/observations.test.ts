import { afterAll, expect, test } from "bun:test"
import { PageFileRows } from "../../../kernel/core/page-file-rows.ts"
import { chooseForFile } from "../scene.ts"
import { makeWorld } from "../world.ts"
import { isOpen, terminalWord } from "../audit/terminal-rows.ts"
import { listenersOf } from "../audit/sockets.ts"
import { COMPUTED, FIRST_VOLUME, InodeField as I, ON_DISK } from "../../../kernel/tables/store.ts"
import { FileType } from "../../../kernel/tables/files.ts"
import { kernelLayout } from "../../../kernel/tables/memory.ts"
import { MAX_SOCKETS, Socket } from "../../../kernel/tables/rows.ts"
import { SOCKET_BASE, stepPages, TERMINAL_BASE } from "../core.ts"
import { SocketState } from "../../../kernel/tables/sockets.ts"
import { TYPE_SHIFT } from "../../../store/log/records.ts"
import { MAX_TERMINALS, T } from "../../../kernel/tables/layout.ts"
import { Y as TerminalRow } from "../../../kernel/tables/terminal.ts"
import { socketsAtWork, socketsInUse } from "../page/sockets.ts"

await chooseForFile(afterAll)

const at = kernelLayout({ processes: 32, pipes: 16, blocks: 32, pages: 64, rows: 64 })

test("a fill keeps the file number across eviction and distinguishes a mount", () => {
  const world = makeWorld()
  const { w, at } = world.files
  const rows = new PageFileRows(world.kernel)
  const row = world.rowOf("/open/a")
  const base = at.inode + row * I.WORDS
  w[base + I.FILE] = ON_DISK | 19
  w[base + I.VOLUME] = FIRST_VOLUME
  expect(rows.identityOf(row)).toBe(19)
  w[base + I.VOLUME] = FIRST_VOLUME + 1
  expect(rows.identityOf(row)).toBe(-19)
  w[base + I.AUX] = 1
  w[base + I.MODE] = FileType.LINK << TYPE_SHIFT
  expect(rows.sourceSlot(row)).toBe(0)
  w[base + I.MODE] = FileType.FILE << TYPE_SHIFT
  expect(rows.sourceSlot(row)).toBe(1)
  w[base + I.AUX] = 0
  expect(rows.sourceSlot(row)).toBe(0)
  expect(rows.sourceSlot(COMPUTED)).toBe(0)
})

test("two listeners on one port stay distinct, and only a listener with a port is advertised", () => {
  const words = new Int32Array(SOCKET_BASE + MAX_SOCKETS * Socket.WORDS)
  const tables = { words }
  const set = (row: number, field: Socket, value: number): void => {
    words[SOCKET_BASE + row * Socket.WORDS + field] = value
  }
  const counts = () => [socketsInUse(tables), socketsAtWork(tables)]
  expect(counts()).toEqual([0, 0])
  const last = MAX_SOCKETS - 1
  for (const row of [0, 1, last]) set(row, Socket.State, SocketState.LISTENING)
  set(0, Socket.Port, 80)
  set(0, Socket.Inode, 21)
  set(last, Socket.Port, 80)
  set(last, Socket.Inode, 19)
  set(2, Socket.State, SocketState.NEW)
  set(2, Socket.Port, 81)
  expect(counts()).toEqual([4, 3])
  set(3, Socket.State, SocketState.CONNECTING)
  set(3, Socket.Peer, 1)
  expect(counts()).toEqual([5, 4])
  set(3, Socket.Peer, 0)
  set(3, Socket.State, SocketState.REFUSED)
  expect(counts()).toEqual([5, 3])
  set(3, Socket.State, SocketState.DEAD)
  expect(counts()).toEqual([5, 3])
  set(4, Socket.State, SocketState.CONNECTED)
  set(4, Socket.Peer, 1)
  expect(counts()).toEqual([6, 4])
  set(4, Socket.Peer, 0)
  expect(counts()).toEqual([6, 3])
  set(4, Socket.State, SocketState.FREE)
  set(4, Socket.Peer, 1)
  expect(counts()).toEqual([5, 3])
  // The other end is there, and then it has closed and only its name is left.
  set(5, Socket.State, SocketState.CONNECTED)
  set(5, Socket.Peer, 7)
  set(6, Socket.State, SocketState.CONNECTED)
  expect(counts()).toEqual([7, 4])
  set(6, Socket.State, SocketState.GONE)
  expect(counts()).toEqual([7, 3])
  expect(listenersOf(tables)).toEqual([
    { port: 80, number: 21 },
    { port: 80, number: 19 },
  ])
})

test("the TypeScript store limits a short write to its share of whole pages", () => {
  expect(stepPages({ ...at, pages: 256 })).toBe(16)
  expect(stepPages({ ...at, pages: 1023 })).toBe(63)
  expect(stepPages({ ...at, pages: 1024 })).toBe(64)
  expect(stepPages({ ...at, pages: 2048 })).toBe(64)
})

test("the last terminal is open with input ended while the preceding row is free", () => {
  const words = new Int32Array(TERMINAL_BASE + MAX_TERMINALS * T.WORDS)
  const last = MAX_TERMINALS - 1
  const row = TERMINAL_BASE + last * T.WORDS
  const tables = { words }
  words[row + T.State] = 1
  expect(isOpen(tables, last)).toBe(true)
  expect(terminalWord(tables, last, TerminalRow.InputOver)).toBe(0)
  words[row + TerminalRow.InputOver] = 1
  expect(isOpen(tables, last)).toBe(true)
  expect(isOpen(tables, last - 1)).toBe(false)
  expect(terminalWord(tables, last, TerminalRow.InputOver)).toBe(1)
  expect(terminalWord(tables, last - 1, TerminalRow.InputOver)).toBe(0)
  words[row + T.State] = 0
  expect(isOpen(tables, last)).toBe(false)
  expect(terminalWord(tables, last, TerminalRow.InputOver)).toBe(1)
})
