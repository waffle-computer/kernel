/** A program that was compiled from a mapped file must not start again once somebody has stored into it. */
import "../../../../kernel/core-install.ts"
import { afterAll, expect, test } from "bun:test"
import { ETXTBSY } from "../../../../kernel/abi/wire.ts"
import { Change } from "../../../../kernel/shared-memory/publication.ts"
import { type OpenPrograms, StoredContents } from "../../../../kernel/worker/program-file.ts"
import { ModeFlag } from "../../../../kernel/tables/store.ts"
import { type ProgramFacts } from "../../../../kernel/worker/task/program-facts.ts"
import { NO_THREAD, Unfinished } from "../../../../kernel/worker/task/unfinished.ts"
import { Core } from "../builds.ts"
import { CREATE } from "../disk-volume.ts"
import { fileRow } from "../findings.ts"
import { PATH } from "../mapping-pages/file.ts"
import { close, fillAt } from "../programs.ts"
import { chooseForFile } from "../../scene.ts"
import { copy, scene } from "../../shared-memory/fixture.ts"
import { callsOf, Mapped, PROGRAM } from "./fixture.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)
const NEXT = "/open/next"
const PART_OF_IT = 100

/** What a Worker does to start the file, or to compile it ahead. A read copies from the buffer under Busy. */
function open(file: Mapped, slot: number, path = PATH) {
  const { program } = file
  const { core } = program
  const caller = core.caller(slot === NO_THREAD ? 0 : slot)
  const files: OpenPrograms = {
    now: (who, handle) => core.openedProgram(who, handle),
    keep: (who, handle) => core.keepProgram(who, handle),
    close: (who, handle) => void core.forgetProgram(Math.max(who, 0), handle),
    read: (_slot, handle, into, at) =>
      file.hold(Change.File, (held) => {
        const count = callsOf(program).read_program(caller, handle, at, into.length)
        file.transfer().finish(count, file.part, held, false)
        into.set(core.stage.subarray(0, count))
        return count
      }),
  }
  const by = new Unfinished(slot)
  const facts: ProgramFacts | number = core.openProgram(slot, path, by)
  if (typeof facts === "number") throw new Error(`no program at ${path}: ${facts}`)
  return new StoredContents(files, slot, facts, by)
}
function store(file: Mapped, program: ReturnType<typeof scene>, at: number, byte: number): void {
  const { data, run, map } = program
  data[copy + at] = byte
  run.note(copy + at, 1)
  const { brings } = file.facts()
  file.hold(Change.Program, (held) => run.exchange({ ...map, seen: brings }, held))
}

for (const [name, isAhead] of [
  ["a start", false],
  ["a compile ahead", true],
] as const) {
  inRust(`${name} notices stores between two reads, and the next one gets the new bytes`, () => {
    const file = new Mapped()
    const program = scene()
    const slot = isAhead ? NO_THREAD : file.h.task.slot
    const old = open(file, slot)
    const bytes = new Uint8Array(PART_OF_IT)
    expect(old.read(bytes, 0)).toBe(PART_OF_IT)
    // Nothing new comes with these, so what is compiled stays right.
    file.hold(Change.Program, (held) => program.run.exchange(program.map, held))
    expect(old.check()).toBe(0)
    store(file, program, PART_OF_IT, 66)
    expect(old.read(bytes, PART_OF_IT)).toBe(PART_OF_IT)
    expect(bytes[0]).toBe(66)
    expect(old.check()).toBe(-ETXTBSY)
    const next = open(file, slot)
    expect(next.key).not.toBe(old.key)
    expect(next.version).toBeGreaterThan(old.version)
    expect(next.read(bytes, PART_OF_IT)).toBe(PART_OF_IT)
    expect(bytes[0]).toBe(66)
    expect(next.check()).toBe(0)
    old.close()
    next.close()
  })
}

inRust("the sender's descriptor may be closed and the name gone before it stores", () => {
  const file = new Mapped()
  const { h, fd } = file
  const slot = h.task.slot
  const old = open(file, slot)
  expect(close(h, fd)).toBe(0)
  h.unlink(PATH)
  const before = file.facts()
  store(file, scene(), 0, 5)
  expect(file.home[0]).toBe(5)
  expect(old.check()).toBe(-ETXTBSY)
  expect(file.facts()).toMatchObject({ brings: before.brings + 1n, isOfImage: false })
  old.close()
})

inRust("stores go to the mapped file and not to the one that replaced it at the path", () => {
  const file = new Mapped()
  const { h } = file
  const slot = h.task.slot
  const old = open(file, slot)
  const made = h.open(NEXT, CREATE)
  expect(fillAt(h, made, 0, 3)).toBe(0)
  h.chmod(NEXT, PROGRAM)
  const { files } = h.world
  const row = files.at.inode + (fileRow(h, NEXT) * (file.row - files.at.inode)) / fileRow(h, PATH)
  files.w[row]! |= ModeFlag.OF_IMAGE
  h.rename(NEXT, PATH)
  const next = open(file, slot)
  const [mapped, other] = [file.facts(), file.facts(row)]
  store(file, scene(), 0, 5)
  expect(old.check()).toBe(-ETXTBSY)
  expect(next.check()).toBe(0)
  expect(file.facts(row)).toEqual({ ...other, brings: mapped.brings + 1n })
  expect(file.facts()).toMatchObject({ isOfImage: false })
  expect(h.wrong).toEqual([])
  old.close()
  next.close()
})
