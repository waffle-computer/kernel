/** A Worker that is ended while its program prints: what counts of the output can also be seen. */
import { afterAll, expect, test } from "bun:test"
import { Core } from "../core/builds.ts"
import { Access, FILE_ACCESS, PAGE_OWNER } from "../../../kernel/tables/layout.ts"
import { Kernel, newMemory, Terminals, formatFiles } from "../core.ts"
import { Master } from "../../../kernel/tables/terminal.ts"
import { kernelLayout } from "../../../kernel/tables/memory.ts"
import { Durable } from "../../../kernel/tables/store.ts"
import { EndingKernel } from "../ending-kernel.ts"
import { chooseForFile } from "../scene.ts"
import { auditTerminals } from "../audit/terminals.ts"

await chooseForFile(afterAll, Core.TYPESCRIPT)

const [LOST, OTHER] = [1, 2]
const [ROWS, COLUMNS] = [24, 80]
const WRITING = Access.Write << FILE_ACCESS
const at = kernelLayout({ pages: 256, processes: 64 })

/** A program with an open terminal. */
function printer(kernel: Kernel, terminal: number): (text: string) => number {
  kernel.begin()
  const terminals = new Terminals(kernel)
  const slot = kernel.createHost(kernel.worker)
  const fd = kernel.update(() => terminals.open(slot, terminal, WRITING, 0, false))
  expect(fd).toBeGreaterThanOrEqual(0)
  const file = kernel.file(slot, fd)
  return (text) => terminals.write(slot, file, true, new TextEncoder().encode(text), false)
}

test.each(["some of the room", "all of the room"])(
  "output that counts can be seen, and makes room for others, when its Worker has ended: %s",
  async (size) => {
    const memory = newMemory(at)
    formatFiles(memory, at, Durable.NO)
    const page = new Kernel(memory, at, PAGE_OWNER)
    page.mutex.mayPark = false
    const screen = new Terminals(page)
    const terminal = page.update(() => screen.create(Master.PAGE, ROWS, COLUMNS))
    const lost = new EndingKernel(memory, at, LOST)
    const print = printer(lost, terminal)
    const printToo = printer(new Kernel(memory, at, OTHER), terminal)
    const { room } = screen.line(terminal)
    const text = "x".repeat(size === "all of the room" ? room : 3)

    lost.endIn(() => print(text))
    await page.recover(LOST)
    const into = new Uint8Array(room)
    let seen = 0
    for (let count = -1; count !== 0; seen += count) count = screen.look(terminal, into)
    expect(seen).toBe(text.length)
    expect(printToo("y")).toBe(1)
    expect(screen.look(terminal, into)).toBe(1)
    expect(auditTerminals(page)).toEqual([])
  },
)
