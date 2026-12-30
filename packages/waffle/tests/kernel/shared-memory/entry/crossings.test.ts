import { expect, test } from "bun:test"
import {
  RUNTIME_FS_SIGNATURES,
  RUNTIME_NET_SIGNATURES,
  RUNTIME_PROC_SIGNATURES,
  WASI_PREVIEW1_SIGNATURES,
} from "../../../../core/preview1-abi.ts"
import { Guest } from "../../../../kernel/abi/guest.ts"
import { crossingOf } from "../../../../kernel/shared-memory/entry/crossings.ts"

const I64 = 0x7e
const TABLES = {
  wasi_snapshot_preview1: WASI_PREVIEW1_SIGNATURES,
  runtime_fs: RUNTIME_FS_SIGNATURES,
  runtime_net: RUNTIME_NET_SIGNATURES,
  runtime_proc: RUNTIME_PROC_SIGNATURES,
}
/** Around these the host itself starts and stops the program. */
const OF_FORKS = [
  "fork_begin",
  "fork_exit",
  "fork_restore",
  "fork_reserve",
  "fork_resume",
  "sleep_reserve",
  "sleep_resume",
]

test("every import has its exchange, with the type that programs import it with", () => {
  const missing: string[] = []
  for (const [module, table] of Object.entries(TABLES))
    for (const [name, { params, results }] of table) {
      const crossing = crossingOf({ module, name })
      if (!crossing) missing.push(name)
      const signature = params.map((type) => (type === I64 ? "I" : "i")).join("")
      if (crossing) expect({ name, signature: crossing.signature }).toEqual({ name, signature })
      if (crossing) expect(crossing.hasResult).toBe(results.length > 0)
    }
  expect(missing.toSorted()).toEqual(OF_FORKS.toSorted())
})

test("the places that a call writes come from its arguments", () => {
  const guest = new Guest()
  guest.bind(new WebAssembly.Memory({ initial: 1, maximum: 1 }))
  const { view } = guest
  const pieces = [
    [4096, 10],
    [8192, 0],
    [100, 7],
  ] as const
  for (const [i, [at, bytes]] of pieces.entries()) {
    view.setUint32(256 + i * 8, at, true)
    view.setUint32(260 + i * 8, bytes, true)
  }
  const writes = (module: string, name: string, ...args: number[]) =>
    crossingOf({ module, name })!.writes?.(args, guest)
  const WASI = "wasi_snapshot_preview1"
  const filled = [
    { from: 4096, bytes: 10 },
    { from: 0, bytes: 0 },
    { from: 100, bytes: 7 },
  ]
  const count = { from: 512, bytes: 4 }
  expect(writes(WASI, "fd_read", 3, 256, 3, 512)).toEqual([count].concat(filled))
  expect(writes(WASI, "fd_pread", 3, 256, 3, 512)).toEqual([count].concat(filled))
  expect(writes(WASI, "fd_write", 3, 256, 3, 512)).toEqual([count])
  expect(writes(WASI, "fd_read", 3, 65532, 3, 512)).toEqual([count])
  expect(writes(WASI, "fd_read", 3, 256, 5000, 512)).toEqual([count])
  expect(writes(WASI, "poll_oneoff", 64, 1024, 3, 512)).toEqual([{ from: 1024, bytes: 96 }, count])
  expect(writes(WASI, "random_get", 64, 9)).toEqual([{ from: 64, bytes: 9 }])
  view.setUint32(600, 16, true)
  expect(writes("runtime_net", "getsockname", 3, 700, 600)).toEqual([
    { from: 700, bytes: 16 },
    { from: 600, bytes: 4 },
  ])
  expect(writes("runtime_proc", "spawn", 64, 100)).toBeUndefined()
})
