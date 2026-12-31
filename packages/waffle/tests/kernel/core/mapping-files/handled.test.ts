/**
 * A signal comes while a call changes the length of a mapped file in several steps and waits between two of them. Its handler runs when
 * the call is over, so nothing of the call is left for the handler to change.
 */
import "../../../../kernel/core-install.ts"
import { afterAll, expect, test } from "bun:test"
import { Open, RIGHT_WRITE, Signal, SignalMode } from "../../../../kernel/abi/wire.ts"
import type { MappedPrograms } from "../../../../kernel/shared-memory/entry/contract.ts"
import { Busy, Pages } from "../../../../kernel/shared-memory/calls.ts"
import { Errno, P } from "../../../../kernel/tables/layout.ts"
import { handlesOf } from "../../audit/handles.ts"
import { chooseForFile } from "../../scene.ts"
import { Core } from "../builds.ts"
import { Cold, MOST_PARKS } from "../cold.ts"
import { Findings } from "../findings.ts"
import { File, PATH } from "../mapping-pages/file.ts"
import { Program as Bridged } from "../program.ts"
import { fillText, makeFarApart, open, resize, writeAt } from "../programs.ts"
import { PAGE, PART, Program } from "./shared.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)
const OTHER = "/open/other"
/** What a program's dispatcher answers after a handler. */
const RAN = 1
/** Where the file ends. The next page already has its place in a page of the map, and that is on the disk. */
const SHORT = 10 * PAGE + 2
const LONGER = 2 * PART

interface Scene {
  readonly cold: Cold
  readonly program: Bridged
  readonly mapper: Program
  readonly file: File
  readonly other: number
  /** The number that the next `open` gets. */
  readonly next: number
}
/** Two files that `make` has made. The first one has its first part mapped, and nothing else of the two is in memory. */
function scene(make: (cold: Cold, path: string) => void): Scene {
  const cold = new Cold(new Findings())
  const { h } = cold
  for (const path of [PATH, OTHER]) make(cold, path)
  const fd = cold.try(() => open(h, PATH, Open.CREAT))
  const other = cold.try(() => open(h, OTHER, Open.CREAT))
  const file = new File(h, fd)
  file.run(Pages.Load)
  const mapper = new Program(file)
  const mapped: MappedPrograms = {
    enter: () => undefined,
    files: () => mapper.imports,
    work: () => {
      throw new Error("this program maps nothing")
    },
  }
  const program = new Bridged(h, 1, undefined, false, 1, mapped)
  cold.near.disk.commit()
  cold.near.forget()
  return { cold, program, mapper, file, other, next: other + 1 }
}
/** `act` runs at the wait with the number `at`, which ends without what it is for. Answers how often the program waits. */
function atWait({ cold, program }: Scene, at: number, act: () => void): () => number {
  let waits = 0
  program.onPark = () => {
    if (++waits > MOST_PARKS) throw new Error("it asks for ever")
    if (waits === at) act()
    else cold.serve()
  }
  return () => waits
}
/** From now on `handler` runs for each SIGINT that the program takes. */
function handles({ cold: { h }, program }: Scene, handler: () => void): void {
  const { by, signals } = h.world
  by.setSignal(h.task, Signal.INT, SignalMode.HANDLE)
  program.place.seat.dispatch = () => {
    if (signals.claimSignal(h.task.slot) !== Signal.INT) return 0
    handler()
    return RAN
  }
}
function finish({ cold: { h }, file }: Scene): void {
  const f = new Findings()
  const { kernel } = h.world
  f.isWhole(h)
  f.equal("a file that is still being changed", kernel.proc(h.task.slot, P.Cuts), 0)
  f.equal("a file that the thread keeps", kernel.proc(h.task.slot, P.Uses), 0)
  expect(f.wrong).toEqual([])
  file.free()
}

function makeShort({ h }: Cold, path: string): void {
  const fd = h.open(path, { flags: Open.CREAT, write: true })
  expect(writeAt(h, fd, SHORT - 2, fillText(h, "cold"))).toBe(0)
  expect(resize(h, fd, SHORT)).toBe(0)
}
/** What comes to the program while it waits for the disk, and how many handlers that has to run. */
const events: Readonly<Record<string, readonly [handlers: number, signals: readonly Signal[]]>> = {
  "a signal with a handler": [1, [Signal.INT]],
  "a stop": [0, [Signal.STOP, Signal.CONT]],
}
/** The handler puts another file at the number of the mapped one. Answers whether the program waited so often. */
function growsAt(ran: number, signals: readonly Signal[], at: number): boolean {
  const s = scene(makeShort)
  const { cold, program, file, other } = s
  const { h } = cold
  const seen: number[] = []
  handles(s, () => {
    seen.push(h.look(PATH).size)
    expect(h.world.by.dup(h.task, other, file.fd, true, false)).toBe(file.fd)
  })
  const waits = atWait(s, at, () => {
    for (const signal of signals) h.world.signals.kill(h.task.pid, signal)
  })
  expect(program.truncate(PATH, LONGER)).toBe(0)
  const isThere = waits() >= at
  expect(seen).toEqual(isThere ? Array.from({ length: ran }, () => LONGER) : [])
  expect([cold.look(PATH).size, cold.look(OTHER).size]).toEqual([LONGER, SHORT])
  finish(s)
  return isThere
}
for (const [what, [ran, signals]] of Object.entries(events))
  inRust(`a mapped file grows by its path to its whole length after ${what}`, () => {
    let at = 1
    while (growsAt(ran, signals, at)) at++
    expect(at).toBeGreaterThan(1)
  })

/** What the handler does with the number that the open would have got. */
const handlers: Readonly<Record<string, (s: Scene) => void>> = {
  "does nothing": () => {},
  "puts another file at its number": ({ cold: { h }, other, next }) =>
    expect(h.world.by.dup(h.task, other, next, true, false)).toBe(next),
}
type Call = (name: string, ...words: number[]) => number
const busyFor = ({ calls, caller }: File["page"], part: number, action: Busy): number =>
  calls.call("mapping_busy", caller, part, action)
/** Somebody else has the part from the call's take with the number `at` on. Once the call has waited for that, nobody can have it. */
function lostAt({ mapper, file }: Scene, at: number): { isLost: boolean } {
  const { calls } = mapper.parts
  const { page } = file
  const call = calls.call.bind(calls) as unknown as Call
  const lost = { isLost: false }
  let takes = 0
  const instead: Call = (name, ...words) => {
    const isTake = name === "mapping_busy" && words[1] === file.part && words[2] === Busy.Take
    if (!isTake) return call(name, ...words)
    if (lost.isLost) return -Errno.IO
    if (++takes === at) expect(busyFor(page, file.part, Busy.Take)).toBe(0)
    return call(name, ...words)
  }
  calls.call = instead as unknown as typeof calls.call
  return lost
}
/** Answers whether the open took the part so often. */
function failsAt(handler: (s: Scene) => void, isPut: boolean, at: number): boolean {
  const s = scene(({ h }, path) => makeFarApart(h, path))
  const { cold, program, file, other, next } = s
  const { h } = cold
  const { kernel, files, signals } = h.world
  const { slot, pid } = h.task
  const before = handlesOf(files).length
  let ran = 0
  handles(s, () => {
    ran++
    // Nothing of the open is left.
    expect(handlesOf(files)).toHaveLength(before)
    handler(s)
  })
  const lost = lostAt(s, at)
  const waits = atWait(s, 1, () => {
    signals.kill(pid, Signal.INT)
    lost.isLost = true
  })
  const errno = program.open(PATH, RIGHT_WRITE, 0, Open.TRUNC)
  if (waits() === 0) {
    expect([errno, ran]).toEqual([0, 0])
    return false
  }
  expect(busyFor(file.page, file.part, Busy.Release)).toBe(0)
  expect([errno, ran]).toEqual([Errno.IO, 1])
  expect(kernel.file(slot, next)).toBe(isPut ? kernel.file(slot, other) : -1)
  expect(handlesOf(files)).toHaveLength(before)
  finish(s)
  return true
}
for (const [what, handler] of Object.entries(handlers))
  inRust(`an open can't get the part of the file that it empties, and a handler ${what}`, () => {
    const isPut = what !== "does nothing"
    let at = 1
    while (failsAt(handler, isPut, at)) at++
    // Not only the first step needs the part, which comes before there is a descriptor.
    expect(at).toBeGreaterThan(2)
  })
