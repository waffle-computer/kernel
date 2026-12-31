/** What a wrong option does, and what a missing one means. */
import { expect, test } from "bun:test"
import { readLife } from "../../../../../kernel/page/api/life/options.ts"
import { createRuntime, runtimeAvailability } from "../../../../../kernel/page/api/start.ts"
import { sourcesOf } from "../../../../../kernel/page/sources.ts"
import type { RuntimeOptions } from "../../../../../runtime.ts"
import { Errno, VfsErrnoError } from "../../../../../vfs/errno.ts"

const ID = "0123456789abcdef0123456789abcdef"
const saved = (filesystem: RuntimeOptions["filesystem"] = {}): RuntimeOptions => ({
  filesystem: { storage: "opfs", ...filesystem },
})

test("without options the files are in memory, and nobody waits for anything for long", () => {
  const { machineId, timezone, sources, ...plan } = readLife({})
  expect(plan).toEqual({
    volume: undefined,
    onBusy: "error",
    reloadGraceMs: 0,
    handoffTimeoutMs: 20_000,
    park: "auto",
    signal: undefined,
    shutdownTimeoutMs: 10_000,
    receipts: [],
    programs: { onDemand: [], preload: [] },
    onStateChange: undefined,
    onStartupStage: undefined,
    mounts: { given: undefined, rootMode: undefined, budgetBytes: undefined },
  })
  expect(machineId).toMatch(/^[0-9a-f]{32}$/)
  expect(readLife({}).machineId).not.toBe(machineId)
  expect(timezone.length).toBeGreaterThan(0)
  expect(sources).toEqual(sourcesOf())
})
test("a volume has the name that it was given, and keeps the machine id that it has", () => {
  expect(readLife(saved())).toMatchObject({ volume: "waffle-workspace", machineId: undefined })
  expect(readLife(saved({ name: "mine", machineId: ID }))).toMatchObject({
    volume: "mine",
    machineId: ID,
  })
  // A name alone keeps nothing.
  expect(readLife({ filesystem: { name: "mine" } }).volume).toBeUndefined()
})
test("what is said about owners comes before the short option, and what is said at the top before both", () => {
  const { signal } = new AbortController()
  expect(readLife(saved({ onBusy: "wait" })).onBusy).toBe("wait")
  const inner = { onBusy: "error", reloadGraceMs: 5, park: "never" } as const
  expect(readLife(saved({ onBusy: "wait", workspaceOwnership: inner }))).toMatchObject(inner)
  const outer = { onBusy: "wait", handoffTimeoutMs: 7, signal } as const
  const both = { ...saved({ workspaceOwnership: inner }), workspaceOwnership: outer }
  expect(readLife(both)).toMatchObject({ ...outer, reloadGraceMs: 0, park: "auto" })
})
test("a time zone at the top comes first, and one that nobody knows is refused", () => {
  const filesystem = { timezone: "Asia/Tokyo" }
  expect(readLife({ filesystem }).timezone).toBe("Asia/Tokyo")
  expect(readLife({ filesystem, timezone: "Europe/Berlin" }).timezone).toBe("Europe/Berlin")
  for (const timezone of ["", "Mars/Base", "europe/berlin", "../etc/passwd", "+02:00"])
    expect(() => readLife({ timezone })).toThrow(RangeError)
})

const times = ["shutdownTimeoutMs", "reloadGraceMs", "handoffTimeoutMs"] as const
/** An option as plain JavaScript may give it. */
function given(name: (typeof times)[number], value: unknown): RuntimeOptions {
  const option = { [name]: value }
  return name === "shutdownTimeoutMs" ? { filesystem: option } : { workspaceOwnership: option }
}
test.each(times)("%s takes every time that a timer can keep, and nothing else", (name) => {
  for (const ms of [0, 0.5, 2 ** 31 - 1]) expect(readLife(given(name, ms))[name]).toBe(ms)
  for (const wrong of [-1, NaN, Infinity, 2 ** 31, null, "1000"])
    expect(() => createRuntime(given(name, wrong))).toThrow(
      expect.objectContaining({
        errno: Errno.EINVAL,
        message: `${name} must be a number of milliseconds from 0 to 2147483647`,
      }),
    )
  expect(runtimeAvailability().state).toBe("free")
})
test("a machine id that is none, and a storage that is none, are refused", () => {
  for (const machineId of ["", ID.toUpperCase(), ID.slice(1), `${ID}\n`])
    expect(() => readLife({ filesystem: { machineId } })).toThrow(TypeError)
  const storage = "indexeddb" as "opfs"
  expect(() => readLife({ filesystem: { storage } })).toThrow(
    expect.objectContaining({ code: "INVALID_VFS_SETTINGS" }),
  )
})
function errnoOf(work: () => unknown): number | undefined {
  try {
    work()
  } catch (error) {
    if (error instanceof VfsErrnoError) return error.errno
    throw error
  }
  return undefined
}
test("an option that createRuntime doesn't have is refused by its name", () => {
  const gone = {
    onProcessAdmission: () => {},
    observeOperations: true,
    hostIdentity: {},
    processHost: () => {},
  }
  // JavaScript can say what the types don't let.
  const start = (options: object) => () => createRuntime(options as RuntimeOptions)
  for (const [name, value] of Object.entries(gone))
    expect(start({ [name]: value })).toThrow(`createRuntime has no option ${name}`)
  for (const name of ["fs", "preview1", "notification", "processOwner"])
    expect(start({ workers: { [name]: "/worker.js" } })).toThrow(
      `createRuntime has no option workers.${name}`,
    )
  expect(runtimeAvailability().state).toBe("free")
  // One that isn't set asks for nothing.
  expect(readLife({ observeOperations: undefined } as RuntimeOptions).volume).toBeUndefined()
})
test("a volume's file has a name that is possible, and that no other one begins with", () => {
  const fileOf = (name: string): string | undefined => readLife(saved({ name })).volume
  expect(fileOf("my.app/v1")).toBe("my%2Eapp%2Fv1")
  expect(fileOf("my.app")!.startsWith(`${fileOf("my")}.`)).toBe(false)
  expect(fileOf("6f9619ff-8b86-d011-b42d-00c04fc964ff")).toBe(
    "6f9619ff-8b86-d011-b42d-00c04fc964ff",
  )
  expect(errnoOf(() => fileOf("x".repeat(201)))).toBe(Errno.ENAMETOOLONG)
  expect(errnoOf(() => fileOf(""))).toBe(Errno.EINVAL)
})

const badPrograms = {
  get preload(): never {
    throw new Error("unreadable")
  },
}
const badFiles = {
  get onStateChange(): never {
    throw new Error("unreadable")
  },
}
const unreadable = [{ programs: badPrograms }, { filesystem: badFiles }]
test.each(unreadable)("a throwing option leaves no start behind", (options) => {
  let starts = 0
  const start = async (): Promise<never> => {
    starts++
    throw new Error("unexpected start")
  }
  expect(() => createRuntime(options, start)).toThrow("unreadable")
  expect([starts, runtimeAvailability().state]).toEqual([0, "free"])
})

/** A caller's slice can hand the runtime an object that still calls the caller. */
class Programs extends Array<never> {
  override slice(): never[] {
    return new Proxy([], {
      get() {
        throw new Error("read after startup")
      },
    })
  }
}
test("startup never reads a caller's slice of either program list", async () => {
  const programs = { onDemand: new Programs(), preload: new Programs() }
  const stopped = new Error("stopped")
  const runtime = createRuntime({ programs }, () => Promise.reject(stopped))
  try {
    await expect(runtime.filesystem.ready()).rejects.toBe(stopped)
  } finally {
    await runtime.dispose()
  }
})

test("the host and mount plan use the first reading of the page's options", async () => {
  const reads = { workers: 0, files: 0, filesystem: 0, root: 0, folder: 0 }
  const runtime = createRuntime({
    get workers() {
      reads.workers++
      return {}
    },
    get files() {
      reads.files++
      return undefined
    },
    get filesystem() {
      reads.filesystem++
      return {}
    },
    mounts: [
      {
        at: "/",
        get type() {
          reads.root++
          return "tmpfs" as const
        },
      },
      {
        at: "/dir",
        hostPath: "/dir",
        get type() {
          reads.folder++
          return "host" as const
        },
      },
    ],
  })
  try {
    await expect(runtime.filesystem.ready()).rejects.toThrow("option workers")
    expect(reads).toEqual({ workers: 1, files: 1, filesystem: 1, root: 1, folder: 1 })
  } finally {
    await runtime.dispose()
  }
})

test("a throwing ownership signal leaves no page or abort listeners behind", () => {
  let listeners = 0
  const listen = () => {
    listeners++
    return () => void listeners--
  }
  const view = { isHidden: () => false, isStoppedWhenHidden: () => false, listen }
  const signal: AbortSignal = {
    get aborted(): never {
      throw new Error("cannot read signal")
    },
    reason: undefined,
    onabort: null,
    addEventListener: () => void listeners++,
    removeEventListener: () => void listeners--,
    dispatchEvent: () => true,
    throwIfAborted: () => {},
  }
  const options = { ...saved(), workspaceOwnership: { signal } }
  expect(() => createRuntime(options, undefined, view)).toThrow("cannot read signal")
  expect([listeners, runtimeAvailability().state]).toEqual([0, "free"])
})
