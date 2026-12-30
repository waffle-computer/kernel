import { expect, test } from "bun:test"
import { countsOf } from "../audit/counts.ts"
import { diskLost, handlesOf, orphansOf } from "../audit/handles.ts"
import { BLOCK_BASE, HandleField as H, MAX_FILES } from "../core.ts"
import {
  F,
  FILE_BASE,
  FileKind,
  I,
  P,
  PAGE_OWNER,
  PIPE_BASE,
  PROC_BASE,
  ProcState,
} from "../../../kernel/tables/layout.ts"
import { Head } from "../../../kernel/tables/store.ts"
import { kernelLayout } from "../../../kernel/tables/memory.ts"
import { Kind } from "../../../kernel/tables/kinds.ts"

const at = kernelLayout({ processes: 32, pipes: 16, blocks: 32, pages: 64, rows: 64 })
const IN_USE = 1

test("the last row of each table counts, but unused space beyond it does not", () => {
  const words = new Int32Array(at.base)
  const counts = () => countsOf({ words, at })
  words[PROC_BASE + at.processes * P.WORDS + P.State] = ProcState.Running
  words[PIPE_BASE + at.pipes * I.WORDS + I.State] = IN_USE
  words[BLOCK_BASE + at.blocks] = IN_USE
  expect(counts()).toEqual({ processes: 0, files: 0, pipes: 0, blocks: 0 })
  words[PROC_BASE + P.State] = ProcState.Running
  words[PROC_BASE + P.WORDS + P.State] = ProcState.Ready
  words[FILE_BASE + F.Kind] = FileKind.PipeRead
  words[PROC_BASE + (at.processes - 1) * P.WORDS + P.State] = ProcState.Zombie
  words[FILE_BASE + (MAX_FILES - 1) * F.WORDS + F.Kind] = FileKind.Regular
  words[PIPE_BASE + (at.pipes - 1) * I.WORDS + I.State] = IN_USE
  words[BLOCK_BASE + at.blocks - 1] = IN_USE
  expect(counts()).toEqual({ processes: 3, files: 2, pipes: 1, blocks: 1 })
})

test("the observer runs after reading one kind and before reading the next", () => {
  const words = new Int32Array(at.base)
  words[FILE_BASE + F.Kind] = FileKind.Regular
  const seen = countsOf({ words, at }, (file) => {
    if (file !== 0) return
    words[FILE_BASE + F.Kind] = FileKind.Free
    words[FILE_BASE + F.WORDS + F.Kind] = FileKind.PipeRead
  })
  expect(seen.files).toBe(2)
  expect(countsOf({ words, at }).files).toBe(1)
})

test("only a folder close waiting for the host stops counting before the row is free", () => {
  const words = new Int32Array(at.base)
  const files = () => countsOf({ words, at }).files
  words[FILE_BASE + F.Kind] = Kind.FOLDER
  expect(files()).toBe(1)
  words[FILE_BASE + F.Own] = ~0
  expect(files()).toBe(0)
  words[FILE_BASE + F.Kind] = FileKind.Regular
  expect(files()).toBe(1)
})

test("a Worker holds a handle directly only beyond the file rows", () => {
  const high = 6
  const w = new Int32Array(at.handle + high * H.WORDS)
  const files = { w, at }
  w[Head.HANDLE_HIGH] = high
  const first = at.handle + H.WORDS
  const last = at.handle + (high - 1) * H.WORDS
  w[first + H.INODE] = 5
  w[first + H.OWNER] = MAX_FILES
  const other = at.handle + 2 * H.WORDS
  const page = at.handle + 3 * H.WORDS
  w[other + H.INODE] = 8
  w[other + H.OWNER] = MAX_FILES + 1 + 2
  w[page + H.INODE] = 9
  w[page + H.OWNER] = MAX_FILES + 1 + PAGE_OWNER
  w[last + H.INODE] = 7
  w[last + H.OWNER] = MAX_FILES + 1
  expect(handlesOf(files)).toEqual([
    { handle: 1, ino: 5, worker: undefined },
    { handle: 2, ino: 8, worker: 2 },
    { handle: 3, ino: 9, worker: PAGE_OWNER },
    { handle: high - 1, ino: 7, worker: 0 },
  ])
  expect(orphansOf(files, 0)).toEqual([high - 1])
  expect(orphansOf(files, 1)).toEqual([])
  expect(orphansOf(files, 2)).toEqual([2])
  expect(orphansOf(files, PAGE_OWNER)).toEqual([3])
  w[last + H.INODE] = 0
  expect(orphansOf(files, 0)).toEqual([])
  expect(diskLost(files)).toBe(false)
  w[Head.DISK_GONE] = IN_USE
  expect(diskLost(files)).toBe(true)
})
