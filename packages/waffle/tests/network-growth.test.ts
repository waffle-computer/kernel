import { fileURLToPath } from "node:url"
import { expect, test } from "bun:test"
import { OWNED_CLEANUP_MS } from "../scripts/owned-command.ts"
import { assertUniformBytes } from "../tooling/network-growth.ts"
import { SubprocessBudget } from "./owned-subprocess.ts"

const PAGE_BYTES = 65_536

test("assertUniformBytes accepts matching slices across alignment, chunk and resizable boundaries", () => {
  const fixed = new ArrayBuffer(PAGE_BYTES + 193)
  new Uint8Array(fixed).fill(0x5a)
  assertUniformBytes(fixed, 0, 0, 0x5a)
  assertUniformBytes(fixed, 3, 1, 0x5a)
  assertUniformBytes(fixed, 3, PAGE_BYTES - 17, 0x5a)
  assertUniformBytes(fixed, 0, PAGE_BYTES, 0x5a)
  assertUniformBytes(fixed, 7, PAGE_BYTES + 137, 0x15a)
  const resizable = new ArrayBuffer(128, { maxByteLength: PAGE_BYTES * 2 })
  new Uint8Array(resizable).fill(0x3c)
  assertUniformBytes(resizable, 5, 117, 0x3c)
  resizable.resize(PAGE_BYTES + 64)
  new Uint8Array(resizable).fill(0xc3)
  assertUniformBytes(resizable, 11, PAGE_BYTES + 33, 0xc3)
})

test("assertUniformBytes reports exact offset and byte values on mismatch", () => {
  const buffer = new ArrayBuffer(PAGE_BYTES + 128)
  const view = new Uint8Array(buffer)
  view.fill(0x2a)
  view[3] = 0x2b
  expect(() => assertUniformBytes(buffer, 3, 64, 0x2a)).toThrow(
    "Byte mismatch at offset 0 of 64: expected 42, got 43",
  )
  view[3] = 0x2a
  view[3 + PAGE_BYTES + 19] = 0x99
  expect(() => assertUniformBytes(buffer, 3, PAGE_BYTES + 64, 0x2a)).toThrow(
    `Byte mismatch at offset ${PAGE_BYTES + 19} of ${PAGE_BYTES + 64}: expected 42, got 153`,
  )
})

// Each control runs in an owned child process whose limit is only a hang guard; speed is not
// what it checks. Under stress-ng the slowest runs took 88 s (wasm) and 293 s (buffer, about 16 s
// of CPU), far past the old 45 s guard. The file shares one budget, so the first wedged child
// spends it, later controls fail at once, and the whole file ends well inside the Core CI job's
// 35 minute cap instead of being cancelled with it.
const budget = new SubprocessBudget("network-growth.test.ts", 12 * 60_000)
/** Spawn, output capture and assertions after the child's own deadline and cleanup. */
const CAP_SLACK_MS = 5_000

async function control(script: string, args: readonly string[], limitMs: number) {
  const path = fileURLToPath(new URL(script, import.meta.url))
  const ran = await budget
    .child(args.join(" "), limitMs + OWNED_CLEANUP_MS)
    .run([process.execPath, path].concat(args), { limitMs })
  expect(ran.exitCode, ran.stdout.concat(ran.stderr)).toBe(0)
  return ran.stdout
}

const growthLimitMs = { wasm: 300_000, buffer: 600_000 }
for (const form of ["wasm", "buffer"] as const) {
  test(
    `${form} all 136 slabs preserve fragmented full queues and reuse`,
    async () => {
      const output = await control("./network-growth-control.ts", [form], growthLimitMs[form])
      expect(output).toContain('"growthPages":')
      console.log(output.trim())
    },
    growthLimitMs[form] + OWNED_CLEANUP_MS + CAP_SLACK_MS,
  )
}

const RESOURCE_LIMIT_MS = 60_000
for (const form of ["wasm", "buffer"]) {
  for (const mode of ["churn", "envelope"]) {
    test(
      `${form} ${mode} refuses without allocation and stays healthy`,
      async () => {
        const output = await control(
          "./network-resource-control.ts",
          [form, mode],
          RESOURCE_LIMIT_MS,
        )
        expect(output).toContain('"result":"pass"')
      },
      RESOURCE_LIMIT_MS + OWNED_CLEANUP_MS + CAP_SLACK_MS,
    )
  }
}
