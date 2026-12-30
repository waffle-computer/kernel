import { afterAll, expect, test } from "bun:test"
import { Errno, P } from "../../../kernel/tables/layout.ts"
import { Unfinished } from "../../../kernel/worker/task/unfinished.ts"
import { openedProgram } from "../program-files.ts"
import { programsFor } from "../../../kernel/worker/starting.ts"
import { chooseForFile } from "../scene.ts"
import { makeWorld } from "../world.ts"

await chooseForFile(afterAll)

test("a Worker reads the opened executable and keeps its file after closing the handle", () => {
  const { kernel, root, calls, seat } = makeWorld()
  const path = "/open/program"
  const bytes = Uint8Array.of(4, 8, 15, 16, 23, 42)
  root.put(path, bytes, 0o755)
  const files = programsFor(calls)
  const task = seat.proc
  const { slot } = task
  const by = new Unfinished(slot)
  const found = files.find(task, path, by)
  if (!found || typeof found === "number") throw new Error(`no executable: ${found}`)
  expect(found.size).toBe(bytes.length)
  const opened = openedProgram(calls, files.open(task, path, by))
  expect(opened.handle).toBeGreaterThan(0)
  expect(opened.key).toBe(found.key)
  expect(files.now(slot, opened.handle)).toMatchObject({ key: found.key, size: bytes.length })
  const into = new Uint8Array(bytes.length)
  expect(files.read(slot, opened.handle, into, 0, by)).toBe(bytes.length)
  expect(into).toEqual(bytes)
  expect(kernel.proc(slot, P.Uses)).toBe(0)
  expect(files.keep(slot, opened.handle)).toBe(0)
  const kept = kernel.proc(slot, P.Uses)
  expect(kept).toBeGreaterThan(0)
  // Rust tracks the particular start. A later one can have the very same handle.
  if (kernel.core) {
    files.close(slot, opened.handle, new Unfinished(slot))
    expect(files.now(slot, opened.handle)).toMatchObject({ key: found.key, size: bytes.length })
  }
  files.close(slot, opened.handle, by)
  expect(files.now(slot, opened.handle)).toBe(-Errno.BADF)
  expect(kernel.proc(slot, P.Uses)).toBe(kept)
})
