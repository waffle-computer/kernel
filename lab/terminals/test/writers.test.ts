/** Who may write to a terminal while a long `write` of somebody else is not through. The programs' side is `guests/writers.c`. */
import { expect, test } from "bun:test"
import { Kernel, Ready } from "../../combined/kernel/kernel.ts"
import { Access, Errno, FILE_ACCESS, P, PAGE_OWNER, Signal } from "../../combined/kernel/layout.ts"
import { kernelLayout, newMemory } from "../../combined/kernel/memory.ts"
import { SharedStore } from "../../files/src/shared/shared-store.ts"
import { auditAdded, terminalsOf } from "../install.ts"
import { parkPlacement } from "../../abi/placement.ts"
import { makeWorld } from "../../combined/core/world.ts"
import { makeGuestImports } from "../../combined/imports.ts"
import { Kind } from "../kernel/kinds.ts"
import { Master } from "../kernel/tty.ts"

const layout = kernelLayout({ pages: 64 })
const FIRST = 0
const OTHER = 1
/** More than the terminal has room for. */
const LONG = new Uint8Array(200_000).fill(97)
const SHORT = new Uint8Array([98])

interface World {
  readonly page: Kernel
  readonly terminal: number
  readonly one: Program
  readonly two: Program
  /** The page draws all there is, so there is room again. */
  draw(): void
}
/** Two programs in two Workers, with one terminal that the page draws. */
function world(): World {
  const memory = newMemory(layout)
  SharedStore.format(memory, layout, false)
  const page = new Kernel(memory, layout, PAGE_OWNER)
  const terminal = page.update(() => terminalsOf(page).create(Master.PAGE, 24, 80))
  const [one, two] = [FIRST, OTHER].map((worker) => {
    const kernel = new Kernel(memory, layout, worker)
    const terminals = terminalsOf(kernel)
    const slot = kernel.fork(kernel.createHost(worker))
    const fd = kernel.update(() => terminals.open(slot, terminal, (Access.Read | Access.Write) << FILE_ACCESS, 0, false))
    const file = kernel.file(slot, fd)
    return {
      kernel, slot, terminals, file,
      write: (from: Uint8Array, goesOn = false) => terminals.write(slot, file, false, from, goesOn),
      tryToWrite: (from: Uint8Array) => terminals.write(slot, file, true, from, false),
      canWrite: () => (terminals.readiness(file, Access.Write) & Ready.Out) !== 0,
      wakes: () => kernel.proc(slot, P.Wake),
    }
  }) as [Program, Program]
  const into = new Uint8Array(65_536)
  return {
    page, terminal, one, two,
    draw(): void {
      while (terminalsOf(page).look(terminal, into) > 0);
    },
  }
}
interface Program {
  readonly kernel: Kernel
  readonly slot: number
  readonly terminals: ReturnType<typeof terminalsOf>
  readonly file: number
  write(from: Uint8Array, goesOn?: boolean): number
  tryToWrite(from: Uint8Array): number
  canWrite(): boolean
  wakes(): number
}
/** Writes until there is no room. */
function begin({ write }: Program): void {
  const count = write(LONG)
  expect(count).toBeGreaterThan(0)
  expect(count).toBeLessThan(LONG.length)
  expect(write(LONG.subarray(count))).toBeLessThan(0)
}

test("nobody else writes before a long write is through, whatever room there is", () => {
  const { one, two, draw } = world()
  begin(one)
  draw()
  expect(two.canWrite()).toBe(false)
  expect(two.tryToWrite(SHORT)).toBe(-Errno.AGAIN)
  expect(two.write(SHORT)).toBeLessThan(0)
  const before = two.wakes()
  expect(one.write(SHORT)).toBe(1)
  expect(two.wakes()).toBeGreaterThan(before)
  expect(two.canWrite()).toBe(true)
  expect(two.write(SHORT)).toBe(1)
})

test("a write in several pieces keeps the terminal between them", () => {
  const { one, two, terminal } = world()
  expect(one.write(SHORT, true)).toBe(1)
  expect(two.tryToWrite(SHORT)).toBe(-Errno.AGAIN)
  expect(one.write(SHORT)).toBe(1)
  expect(two.tryToWrite(SHORT)).toBe(1)
  expect(terminalsOf(two.kernel).isWriting(two.slot, terminal)).toBe(false)
})

test("whoever has to wait first writes first", () => {
  const { one, two, draw, terminal } = world()
  while (two.tryToWrite(LONG) > 0);
  // As the import does when the call has its answer.
  two.terminals.endWrite(two.slot, terminal)
  expect(one.write(SHORT)).toBeLessThan(0)
  draw()
  expect(two.tryToWrite(SHORT)).toBe(-Errno.AGAIN)
  expect(one.write(SHORT)).toBe(1)
  expect(two.tryToWrite(SHORT)).toBe(1)
})

const ENDS: Record<string, (world: World) => unknown> = {
  "its program ends": ({ one }) => one.kernel.end(one.slot, 0),
  "its Worker ends": ({ page }) => page.recover(FIRST),
  "its write ends early": ({ one, terminal }) => one.terminals.endWrite(one.slot, terminal),
  "its program is stopped": ({ one, page }) => page.kill(one.kernel.proc(one.slot, P.Pid), Signal.STOP),
}

for (const [name, end] of Object.entries(ENDS))
  test(`others go on when ${name}`, async () => {
    const made = world()
    const { one, two, draw, page } = made
    begin(one)
    expect(two.write(SHORT)).toBeLessThan(0)
    const before = two.wakes()
    await end(made)
    expect(two.wakes()).toBeGreaterThan(before)
    draw()
    expect(two.write(SHORT)).toBe(1)
    expect(auditAdded(page)).toEqual([])
  })

test("a stopped program takes no turn before it goes on", () => {
  const { one, two, draw, page } = world()
  begin(one)
  const pid = one.kernel.proc(one.slot, P.Pid)
  page.kill(pid, Signal.STOP)
  draw()
  expect(one.write(LONG)).toBeLessThan(0)
  expect(two.write(SHORT)).toBe(1)
  page.kill(pid, Signal.CONT)
  expect(one.write(SHORT)).toBe(1)
})

test("a terminal that nobody draws any more holds up nobody", () => {
  const { one, two, page, terminal } = world()
  begin(one)
  expect(two.write(SHORT)).toBeLessThan(0)
  const before = two.wakes()
  terminalsOf(page).askEnd(terminal)
  expect(two.wakes()).toBeGreaterThan(before)
  expect(two.write(SHORT)).toBe(-Errno.IO)
  expect(auditAdded(page)).toEqual([])
})

test("a call with several pieces says of each but the last that there is more", () => {
  const { calls, seat, guest, kernel } = makeWorld()
  const terminals = terminalsOf(kernel)
  const terminal = kernel.update(() => terminals.create(Master.PAGE, 24, 80))
  const fd = kernel.update(() => terminals.open(seat.proc.slot, terminal, (Access.Read | Access.Write) << FILE_ACCESS, 0, false))
  const told: (readonly [length: number, goesOn: boolean])[] = []
  const usual = calls.added[Kind.TERMINAL]!
  calls.added[Kind.TERMINAL] = {
    ...usual,
    write(p, file, from, nonblocking, goesOn) {
      told.push([from.length, goesOn])
      return usual.write(p, file, from, nonblocking, goesOn)
    },
  }
  const placement = parkPlacement(calls, () => {
    throw new Error("there is room for all of it")
  })
  const imports = makeGuestImports([{ module: "wasi_snapshot_preview1", name: "fd_write" }], seat, guest, calls, placement)
  const write = imports.wasi_snapshot_preview1!.fd_write as (fd: number, iovs: number, count: number, out: number) => number
  const [iovs, out, from, length] = [0, 64, 1024, 2000]
  for (let i = 0; i < 3; i++) for (const [j, word] of [from, length].entries()) guest.view.setUint32(iovs + i * 8 + j * 4, word, true)
  expect(write(fd, iovs, 3, out)).toBe(0)
  expect(guest.view.getUint32(out, true)).toBe(3 * length)
  expect(told).toEqual([[length, true], [length, true], [length, false]])
  expect(terminals.isWriting(seat.proc.slot, terminal)).toBe(false)
})
