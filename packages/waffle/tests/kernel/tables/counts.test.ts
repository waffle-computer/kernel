import { expect, test } from "bun:test"
import { countsOf } from "../audit/counts.ts"
import {
  BLOCK_BASE,
  F,
  FILE_BASE,
  FileKind,
  I,
  kernelLayout,
  Kind,
  MAX_FILES,
  P,
  PIPE_BASE,
  PROC_BASE,
  ProcState,
} from "../core.ts"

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
  words[PROC_BASE + (at.processes - 1) * P.WORDS + P.State] = ProcState.Zombie
  words[FILE_BASE + (MAX_FILES - 1) * F.WORDS + F.Kind] = FileKind.Regular
  words[PIPE_BASE + (at.pipes - 1) * I.WORDS + I.State] = IN_USE
  words[BLOCK_BASE + at.blocks - 1] = IN_USE
  expect(counts()).toEqual({ processes: 2, files: 1, pipes: 1, blocks: 1 })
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
