import { describe, expect, test } from "bun:test"
import { RAW_SIGINFO_BYTES, RawSiginfoOffset } from "../core/control/signal-restart.ts"
import { compileInlineCProbe } from "./linux-parity-libc-build.ts"

const CAN_COMPILE_LIBC = Boolean(process.env.WASI_SDK_PATH)

/** Field names of `struct waffle_raw_siginfo`, each with the offset the kernel writes it at. */
const FIELDS = [
  ["code", RawSiginfoOffset.CODE],
  ["pid", RawSiginfoOffset.PID],
  ["status", RawSiginfoOffset.STATUS],
  ["val_lo", RawSiginfoOffset.VAL_LO],
  ["val_hi", RawSiginfoOffset.VAL_HI],
  ["overrun", RawSiginfoOffset.OVERRUN],
  ["uid", RawSiginfoOffset.UID],
] as const

/** A probe that compiles only when the pinned libc's record has the kernel's layout. */
function layoutProbe(): string {
  const checks = FIELDS.map(
    ([field, offset]) =>
      `_Static_assert(offsetof(struct waffle_raw_siginfo, ${field}) == ${offset}, "${field}");`,
  )
  return [
    "#include <stddef.h>",
    "#include <wasi/waffle_siginfo.h>",
    `_Static_assert(sizeof(struct waffle_raw_siginfo) == ${RAW_SIGINFO_BYTES}, "size");`,
    `_Static_assert(WAFFLE_RAW_SIGINFO_SIZE == ${RAW_SIGINFO_BYTES}, "declared size");`,
  ]
    .concat(checks, ["int main(void) { return 0; }", ""])
    .join("\n")
}

describe.skipIf(!CAN_COMPILE_LIBC)("raw siginfo record", () => {
  for (const target of ["wasm32-wasip1", "wasm32-wasip1-threads"] as const) {
    test(`the kernel writes the pinned libc's layout on ${target}`, async () => {
      const bytes = await compileInlineCProbe("raw-siginfo-layout", layoutProbe(), target)
      expect(bytes.byteLength).toBeGreaterThan(0)
    }, 120_000)
  }
})
