import { WasmOp } from "../packages/waffle/memory/wasm-format.ts"
import { call, guestModule, i32, i64 } from "../packages/waffle/tests/threads-guest-module.ts"
import { I32 } from "../packages/waffle/tests/fixtures/n1-wasm-programs.ts"

const suspend = i32(1024).concat(i32(32768), call(1), WasmOp.Drop)
const guard = i32(256)
/**
 * A threaded program that forks. Both entries reach the intrinsic, and the initializer waits on a
 * guard in the shared memory. No external assembler is needed in the producer job.
 */
export const threadedFork = guestModule({
  imports: [
    { module: "wasi", name: "thread-spawn", params: [I32] },
    { module: "wafflify", name: "suspend", params: [I32, I32] },
  ],
  mutableI32s: 2,
  initial: suspend,
  secondary: [0x20, 1, 0x28, 2, 0, 0x24, 0, 0x20, 1, 0x28, 2, 4, 0x24, 1].concat(suspend),
  start: [2, 0x40, 2, 0x40, 2, 0x40].concat(
    guard,
    i32(0),
    i32(1),
    [0xfe, 0x48, 2, 0, 0x0e, 2, 0, 1, 2, 0x0b],
    guard,
    i32(2),
    [0xfe, 0x17, 2, 0],
    guard,
    i32(-1),
    [0xfe, 0, 2, 0, 0x1a, 0x0c, 1, 0x0b],
    guard,
    i32(1),
    i64(-1n),
    [0xfe, 1, 2, 0, 0x1a, 0x0b],
  ),
})
