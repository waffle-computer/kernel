/** The page types while somebody else has the lock, and the Worker that does the rest of it then ends in the middle. */
import { afterAll, expect, test } from "bun:test"
import { Durable } from "../../../kernel/tables/store.ts"
import { formatFiles, Kernel, Terminals } from "../core.ts"
import { kernelLayout } from "../../../kernel/tables/memory.ts"
import { Master } from "../../../kernel/tables/terminal.ts"
import { PAGE_OWNER } from "../../../kernel/tables/layout.ts"
import { EndingKernel } from "../ending-kernel.ts"
import { memoryFor, pageCore } from "./api/memory.ts"
import { Core } from "../core/builds.ts"
import { isInRust } from "../core/files.ts"
import { chooseForFile } from "../scene.ts"
import { auditTerminals } from "../audit/terminals.ts"

// This tries objects that only the core in TypeScript has. The file goes with that one.
await chooseForFile(afterAll, Core.TYPESCRIPT)
/** `worker/interrupted-terminal.test.ts` tries it in Rust. */
const inTypeScript = test.skipIf(isInRust())

const [LOST, OTHER] = [1, 2]
const [ROWS, COLUMNS] = [24, 80]
const at = kernelLayout({ pages: 256, processes: 64 })

inTypeScript(
  "a key is echoed although the Worker that was about to do that has ended",
  async () => {
    const { memory, core } = memoryFor(at)
    formatFiles(memory, at, Durable.NO)
    const page = new Kernel(memory, at, PAGE_OWNER)
    page.mutex.mayPark = false
    const screen = new Terminals(page)
    const terminal = page.update(() => screen.create(Master.PAGE, ROWS, COLUMNS))
    pageCore(page, core)
    const lost = new EndingKernel(memory, at, LOST)
    lost.begin()
    lost.createHost(LOST)
    const theirs = new Terminals(lost)

    const other = new Kernel(memory, at, OTHER)
    other.lock()
    expect(screen.type(terminal, new TextEncoder().encode("a"))).toBe(1)
    other.commit()
    lost.endIn(() => theirs.serveNotes())
    await page.recover(LOST)
    screen.serveNotes()
    expect(screen.look(terminal, new Uint8Array(COLUMNS))).toBe(1)
    expect(auditTerminals(page)).toEqual([])
  },
)
