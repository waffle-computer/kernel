import { stepPages } from "../../sim/disk/step.ts"
import { expect, test } from "bun:test"
import { awaitsContents, fillIdentity } from "../audit/late-files.ts"
import { listenersOf } from "../audit/sockets.ts"
import {
  COMPUTED, FileType, FIRST_VOLUME, InodeField as I, kernelLayout, MAX_SOCKETS, ON_DISK,
  Socket, SOCKET_BASE, SocketState, TYPE_SHIFT,
} from "../core.ts"
import { socketsAtWork, socketsInUse } from "../page/sockets.ts"

const at = kernelLayout({ processes: 32, pipes: 16, blocks: 32, pages: 64, rows: 64 })

test("a fill keeps the file number across eviction and distinguishes a mount", () => {
  const row = 2
  const base = at.inode + row * I.WORDS
  const w = new Int32Array(base + I.WORDS)
  const store = { w, at }
  w[base + I.FILE] = ON_DISK | 19
  w[base + I.VOLUME] = FIRST_VOLUME
  expect(fillIdentity(store, row)).toBe(19)
  w[base + I.VOLUME] = FIRST_VOLUME + 1
  expect(fillIdentity(store, row)).toBe(-19)
  w[base + I.AUX] = 1
  w[base + I.MODE] = FileType.LINK << TYPE_SHIFT
  expect(awaitsContents(store, row)).toBe(false)
  w[base + I.MODE] = FileType.FILE << TYPE_SHIFT
  expect(awaitsContents(store, row)).toBe(true)
  w[base + I.AUX] = 0
  expect(awaitsContents(store, row)).toBe(false)
  expect(awaitsContents(store, COMPUTED)).toBe(false)
})

test("two listeners on one port stay distinct, and only a listener with a port is advertised", () => {
  const words = new Int32Array(SOCKET_BASE + MAX_SOCKETS * Socket.WORDS)
  const tables = { words }
  const set = (row: number, field: Socket, value: number): void => {
    words[SOCKET_BASE + row * Socket.WORDS + field] = value
  }
  const last = MAX_SOCKETS - 1
  for (const row of [0, 1, last]) set(row, Socket.State, SocketState.LISTENING)
  set(0, Socket.Port, 80)
  set(0, Socket.Inode, 21)
  set(last, Socket.Port, 80)
  set(last, Socket.Inode, 19)
  set(2, Socket.State, SocketState.NEW)
  set(2, Socket.Port, 81)
  set(3, Socket.State, SocketState.CONNECTED)
  set(3, Socket.Peer, 1)
  set(4, Socket.Peer, 1)
  expect(listenersOf(tables)).toEqual([{ port: 80, number: 21 }, { port: 80, number: 19 }])
  expect(socketsInUse(tables)).toBe(5)
  expect(socketsAtWork(tables)).toBe(4)
})

test("a short write takes whole pages up to the cache share or the limit", () => {
  expect(stepPages({ pages: 256 })).toBe(16)
  expect(stepPages({ pages: 1023 })).toBe(63)
  expect(stepPages({ pages: 1024 })).toBe(64)
  expect(stepPages({ pages: 2048 })).toBe(64)
})
