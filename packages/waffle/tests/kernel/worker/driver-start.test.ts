/** A start must cross the page request boundary, even when the parent shares a Worker with its child. */
import { expect, spyOn, test } from "bun:test"
import { WorkerInRust } from "../../../kernel/core/host/worker-in-rust.ts"
import { KernelError } from "../../../kernel/tables/kernel-error.ts"
import {
  Errno,
  FD_PREOPEN,
  G,
  NO_BIRTH,
  P,
  ROOT_UID,
  Signal,
} from "../../../kernel/tables/layout.ts"
import { formatFiles, Files, Kernel } from "../core.ts"
import { kernelLayout } from "../../../kernel/tables/memory.ts"
import { Condemned } from "../../../kernel/tables/process.ts"
import { Durable } from "../../../kernel/tables/store.ts"
import { BIRTH, fixtureBinding } from "../apps/own-core.ts"
import { countsOf } from "../audit/counts.ts"
import { auditFiles } from "../audit/files.ts"
import { auditKernel } from "../audit/kernel.ts"
import { bootReleased, pageFor, usualCore } from "../check.ts"
import { memoryFor } from "../page/api/memory.ts"
import { pageTables } from "../page/page-store.ts"
import { testInRust, testReleased } from "../program-tests.ts"
import { DASH, ENV, sh } from "./driver.ts"

type Host = Awaited<ReturnType<typeof bootReleased>>
const TTY = { rows: 24, columns: 80 }
const ROOT_FD = 3
const FIRST_PID = 1
const PARKED = 78031

/** All driver descriptors and processes go away. A balanced reference count alone wouldn't catch an open pair. */
function inventory(host: Host) {
  const before = countsOf(host.kernel)
  return () => {
    expect(host.calls.atOnce.size).toBe(0)
    expect(countsOf(host.kernel)).toEqual(before)
    expect(auditKernel(host.kernel)).toEqual([])
    expect(auditFiles(host.kernel, pageFor(host.files).files)).toEqual([])
  }
}

test("a stale birth cannot bind the test Worker or touch its area", () => {
  const at = kernelLayout({ pages: 256, processes: 64 })
  const tables = memoryFor(at)
  const { memory, core } = tables
  formatFiles(memory, at, Durable.NO)
  const { page } = pageTables(at, tables)
  const number = 1
  page.allow(number, BIRTH)
  const before = new Uint8Array(memory).slice()
  const bind = (birth: number) =>
    fixtureBinding(
      { memory, at, number, birth, bell: undefined },
      core,
      usualCore,
      () => new Files(memory, at, number + 1),
    )
  expect(() => bind(BIRTH + 1)).toThrow(Condemned)
  expect(Buffer.compare(before, new Uint8Array(memory))).toBe(0)
  expect(bind(BIRTH).kernel.isAllowed(BIRTH)).toBe(true)
  page.allow(number, NO_BIRTH)
  expect(() => bind(NO_BIRTH)).toThrow(Condemned)
})

testReleased(
  "an immediate drain preserves the parked wake and the command's page setup",
  async () => {
    const host = await bootReleased()
    const clean = inventory(host)
    const { kernel, calls } = host
    const { page } = pageFor(host.files)
    expect(page.memory).toBe(kernel.memory)
    expect(kernel).toBeInstanceOf(host.core ? WorkerInRust : Kernel)
    const wake = kernel.onWake!
    const seen: string[] = []
    const restored: number[] = []
    const rows: number[][] = []
    kernel.onWake = (slot) => {
      if (!calls.atOnce.has(slot)) return wake(slot)
      const count = seen.length
      const saved = kernel.parkedAt
      kernel.parkedAt = PARKED
      wake(slot)
      if (seen.length > count) restored.push(kernel.parkedAt)
      kernel.parkedAt = saved
    }
    const stdout = (bytes: Uint8Array) => {
      const line = new TextDecoder().decode(bytes)
      seen.push(line)
      const pid = Number(line.trim())
      const child = kernel.find(pid)
      rows.push([
        kernel.proc(child, P.Uid),
        kernel.proc(child, P.Gid),
        kernel.proc(child, P.Group),
        kernel.proc(child, P.Session),
        kernel.fdWord(child, ROOT_FD) & FD_PREOPEN,
      ])
    }
    try {
      const result = await sh(host, 'echo $$; pwd >&2; read x; echo "$x" >&2; exit 19', {
        user: ROOT_UID,
        cwd: "/tmp",
        env: ENV,
        stdin: new TextEncoder().encode("from input\n"),
        atOnce: true,
        stdout,
      })
      expect(result).toMatchObject({ out: "", err: "/tmp\nfrom input\n", status: 19 })
      expect(seen).toHaveLength(1)
      expect(seen[0]).toMatch(/^[1-9][0-9]*\n$/)
      expect(rows).toEqual([[ROOT_UID, ROOT_UID, Number(seen[0]), Number(seen[0]), FD_PREOPEN]])
      expect(restored).toEqual([PARKED])
      clean()
    } finally {
      kernel.onWake = wake
      host.stop()
    }
  },
)

testReleased("missing executables, EOF and fatal signals leave the next shell usable", async () => {
  const host = await bootReleased()
  const clean = inventory(host)
  try {
    const missing = sh(host, "", { argv: ["/missing"], atOnce: true })
    await expect(missing).rejects.toBeInstanceOf(KernelError)
    await expect(missing).rejects.toMatchObject({ errno: Errno.NOENT })
    clean()
    expect(await sh(host, "read x || echo eof; kill -KILL $$")).toMatchObject({
      out: "eof\n",
      err: "",
      status: 128 + Signal.KILL,
    })
    clean()
    expect(await sh(host, "echo next")).toMatchObject({ out: "next\n", err: "", status: 0 })
    clean()
  } finally {
    host.stop()
  }
})

testReleased("a pipe that fills many times delivers the last byte and EOF", async () => {
  const host = await bootReleased()
  const clean = inventory(host)
  try {
    const text = "abcdefghijklmno\n".repeat(12_000) + "end"
    const stdin = new TextEncoder().encode(text)
    expect(await sh(host, "cat", { stdin })).toMatchObject({ out: text, err: "", status: 0 })
    clean()
    expect(await sh(host, "echo done", { stdin })).toMatchObject({
      out: "done\n",
      err: "",
      status: 0,
    })
    clean()
  } finally {
    host.stop()
  }
})

testReleased("an early terminal close releases the master and all three gifts", async () => {
  const host = await bootReleased()
  const clean = inventory(host)
  const stopped = new Error("terminal closed before launch")
  const opened: number[] = []
  try {
    const terminal = {
      ...TTY,
      onReady: ({ terminal }: { terminal: number }) => {
        opened.push(terminal)
        throw stopped
      },
    }
    await expect(sh(host, "echo too late", { terminal })).rejects.toBe(stopped)
    clean()
    const next = await sh(host, "echo tty", {
      terminal: { ...TTY, onReady: (screen) => void opened.push(screen.terminal) },
    })
    expect(opened).toEqual([0, 0])
    expect(next).toMatchObject({ out: "tty\r\n", err: "", status: 0 })
    clean()
  } finally {
    host.stop()
  }
})

testReleased("the first program sees PID 1 and a second start cannot replace it", async () => {
  const host = await bootReleased()
  const clean = inventory(host)
  try {
    const first = await sh(host, "echo $$; exit 17", { isFirst: true })
    expect(first).toMatchObject({ out: `${FIRST_PID}\n`, err: "", status: 17 })
    expect(host.kernel.words[G.First]).toBeGreaterThan(0)
    clean()
    await expect(sh(host, "echo never", { isFirst: true })).rejects.toMatchObject({
      errno: Errno.EXIST,
    })
    clean()
  } finally {
    host.stop()
  }
})

for (const [reason, reply, errno] of [
  ["missing reply", undefined, Errno.IO],
  ["refused descriptor", -Errno.BADF, Errno.BADF],
  ["lost start", 0, Errno.SRCH],
] as const) {
  testInRust(`a ${reason} at handoff releases pipes, preopen and arguments`, async () => {
    const host = await bootReleased()
    const clean = inventory(host)
    const start = spyOn(host.core!, "startFor").mockReturnValueOnce(reply)
    try {
      const failed = sh(host, "echo never", { stdin: new Uint8Array(1), atOnce: true })
      await expect(failed).rejects.toBeInstanceOf(KernelError)
      await expect(failed).rejects.toMatchObject({ errno })
      expect(start).toHaveBeenCalledTimes(1)
      expect(start.mock.calls[0]![3].descriptors).toHaveLength(3)
      clean()
      expect(await sh(host, "", { argv: [DASH, "-c", "echo again"] })).toMatchObject({
        out: "again\n",
        err: "",
        status: 0,
      })
      clean()
    } finally {
      start.mockRestore()
      host.stop()
    }
  })
}

testInRust("an exception after reserving the start request leaves PID 1 available", async () => {
  const host = await bootReleased()
  const clean = inventory(host)
  const interrupted = new Error("interrupted handoff")
  const start = spyOn(host.core!, "startFor").mockImplementationOnce(() => {
    throw interrupted
  })
  try {
    await expect(sh(host, "echo never", { isFirst: true })).rejects.toBe(interrupted)
    expect(start).toHaveBeenCalledTimes(1)
    expect(host.kernel.words[G.First]).toBe(0)
    clean()
    const first = await sh(host, "echo $$", { isFirst: true })
    expect(first).toMatchObject({ out: `${FIRST_PID}\n`, err: "", status: 0 })
    clean()
  } finally {
    start.mockRestore()
    host.stop()
  }
})
