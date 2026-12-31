/**
 * What the part beside a program does between the steps of a datagram, where others can come in. The kernel here is a list of
 * answers. `LAB_CORE_MODULES=DIRECTORY bun packages/waffle/tests/kernel/core/messages.ts`.
 */
import { JS_TAG, newBroken } from "../../../kernel/abi/gate.ts"
import { Errno } from "../../../kernel/tables/layout.ts"
import { Domain, NetErrno, SocketType } from "../../../kernel/tables/sockets.ts"
import { THROWN } from "../../../kernel/abi/module-shape.ts"
import { Answer, Step } from "../../../kernel/core/shared-numbers.ts"
import { casesFor } from "./chosen-cases.ts"
import { bridgesAlone, withTheRest } from "./files.ts"

const FD = 3
const STAGE_BYTES = 8192
/** Of the program's memory. */
const PAGES = 4
/** More than two steps have. */
const LARGE = 20_000
const LITTLE = 10
const [LIST, OUT, FLAGS, LENGTH, NAME, BUFFER] = [0, 256, 260, 264, 272, 4096] as const
const [PORT, OTHER_PORT] = [700, 800] as const
const UNTOUCHED = 0xdead
const BUDGET = 1000
const REFUSED = 14

/** One step: what the call says to the kernel, and what that answers. */
interface Played {
  /** How much is still to come or to go, and for a receive from where on. */
  readonly bytes: number
  readonly from?: number
  readonly answer?: number
  /** Of the whole datagram. */
  readonly length?: number
  readonly port?: number
  /** What the kernel puts onto the stage, or finds there. */
  readonly byte?: number
}
interface Scene {
  readonly call: "sendto" | "recvfrom" | "fd_read" | "fd_write"
  readonly steps: readonly Played[]
  readonly errno: number
  readonly count: number
  /** The bytes that a receive has in the end. */
  readonly byte?: number
  readonly port?: number
}
const parts = (byte: number, port = PORT): readonly Played[] =>
  [0, STAGE_BYTES, 2 * STAGE_BYTES].map((from) => ({
    bytes: LARGE - from,
    from,
    length: LARGE,
    port,
    byte,
  }))
const gone: Played = { bytes: LARGE - STAGE_BYTES, from: STAGE_BYTES, length: 0, port: 0 }
const [ONE, TWO] = [0x4f, 0x54] as const
const scenes: Readonly<Record<string, Scene>> = {
  "a large one comes in three steps": {
    call: "recvfrom",
    steps: parts(ONE),
    errno: 0,
    count: LARGE,
    byte: ONE,
    port: PORT,
  },
  "somebody else takes it after the first step, and a small one follows": {
    call: "recvfrom",
    steps: [
      parts(ONE)[0]!,
      gone,
      { bytes: LARGE, from: 0, length: LITTLE, port: OTHER_PORT, byte: TWO },
    ],
    errno: 0,
    count: LITTLE,
    byte: TWO,
    port: OTHER_PORT,
  },
  "somebody else takes it, and a large one follows": {
    call: "fd_read",
    steps: [parts(ONE)[0]!, gone, ...parts(TWO)],
    errno: 0,
    count: LARGE,
    byte: TWO,
  },
  "somebody else takes it, and then there is an error": {
    call: "recvfrom",
    steps: [parts(ONE)[0]!, gone, { bytes: LARGE, from: 0, answer: -REFUSED }],
    errno: REFUSED,
    count: UNTOUCHED,
  },
  "a step that the core does not make": {
    call: "recvfrom",
    steps: [
      parts(ONE)[0]!,
      { bytes: LARGE - STAGE_BYTES, from: STAGE_BYTES, answer: Answer.NOT_HERE },
    ],
    errno: Errno.IO,
    count: UNTOUCHED,
  },
  "a large one goes in three steps": {
    call: "sendto",
    steps: parts(0).map(({ bytes }) => ({ bytes })),
    errno: 0,
    count: LARGE,
  },
  "a large one goes with write": {
    call: "fd_write",
    steps: parts(0).map(({ bytes }) => ({ bytes })),
    errno: 0,
    count: LARGE,
  },
  "the last step of one is refused": {
    call: "sendto",
    steps: parts(0).map(({ bytes }, i) => (i < 2 ? { bytes } : { bytes, answer: -REFUSED })),
    errno: REFUSED,
    count: UNTOUCHED,
  },
}

const { bridge: module } = await bridgesAlone()
type Imports = Record<string, Record<string, WebAssembly.ImportValue>>

function played({ call, steps, errno, count, byte, port }: Scene): readonly string[] {
  const wrong: string[] = []
  const equal = (what: string, got: unknown, want: unknown): void => {
    if (got !== want) wrong.push(`${what}: ${String(got)} instead of ${String(want)}`)
  }
  const memory = new WebAssembly.Memory({ initial: PAGES })
  const [view, bytes] = [new DataView(memory.buffer), new Uint8Array(memory.buffer)]
  const stage = new Uint8Array(STAGE_BYTES)
  const staged = new DataView(stage.buffer)
  view.setUint32(LIST, BUFFER, true)
  view.setUint32(LIST + 4, LARGE, true)
  view.setUint32(OUT, UNTOUCHED, true)
  view.setUint32(LENGTH, 0, true)
  // Each step has a byte of its own.
  for (let i = 0; i < LARGE; i++) bytes[BUFFER + i] = 1 + Math.floor(i / STAGE_BYTES)
  let made = 0
  let isKept = false
  const step = (wanted: number, how: number, from: number | undefined): bigint => {
    const now = steps[made++]
    if (!now) throw new Error("one step too many")
    const isFirst = made === 1
    equal(`step ${made}, its bytes`, wanted, now.bytes)
    equal(`step ${made}, where it begins`, from, now.from)
    equal(`step ${made}, whether more may follow`, (how & Step.MORE) !== 0, true)
    equal(`step ${made}, whether it goes on`, (how & Step.LATER) !== 0, !isFirst)
    isKept = true
    const { answer = Answer.DONE } = now
    if (answer !== Answer.DONE) return BigInt(answer) << 32n
    const part = Math.min(wanted, STAGE_BYTES)
    if (from === undefined) {
      const own = stage.subarray(0, part).filter((it) => it === made).length
      equal(`step ${made}, its own bytes`, own, part)
      return BigInt(part)
    }
    stage.fill(now.byte ?? 0)
    return (BigInt(Domain.INET4) << 32n) | BigInt(((now.port ?? 0) << 16) | (now.length ?? 0))
  }
  const offered = {
    program: { memory, pages: () => PAGES },
    kernel: {
      socket_type: () => SocketType.DGRAM,
      read: () => BigInt(-NetErrno.PROTOTYPE) << 32n,
      write: () => BigInt(-NetErrno.PROTOTYPE) << 32n,
      take_pages: () => BigInt(Answer.NOT_HERE) << 32n,
      // A datagram goes as a whole, so there is no block for the first of its bytes.
      take_block: () => BigInt(Answer.DONE) << 32n,
      send: (_caller: number, _fd: number, wanted: number, how: number) =>
        step(wanted, how, undefined),
      receive: (_caller: number, _fd: number, wanted: number, how: number, from: number) =>
        step(wanted, how, from),
      own_address: (_caller: number, domain: number, port: number) => {
        staged.setUint32(0, domain, true)
        staged.setUint32(4, port, true)
        return 8
      },
      put_long: (_caller: number, offset: number, value: bigint) =>
        void staged.setBigUint64(offset, value, true),
      take_long: (_caller: number, offset: number) => staged.getBigUint64(offset, true),
      let_go: () => {
        isKept = false
        return Answer.DONE
      },
    },
    stage: {
      fill: (from: number, offset: number, count: number) =>
        void stage.set(bytes.subarray(from, from + count), offset),
      empty: (offset: number, to: number, count: number) =>
        void bytes.set(stage.subarray(offset, offset + count), to),
    },
    turns: {
      budget: new WebAssembly.Global({ value: "i32", mutable: true }, BUDGET),
      broken: newBroken(),
      [THROWN[1]]: JS_TAG,
    },
  } as unknown as Imports
  const { exports } = new WebAssembly.Instance(module, withTheRest(module, offered))
  view.setUint32(LENGTH, 8, true)
  const [from, args] = {
    sendto: ["runtime_net", [FD, BUFFER, LARGE, 0, 0, 0, OUT]],
    recvfrom: ["runtime_net", [FD, BUFFER, LARGE, 0, NAME, LENGTH, OUT, FLAGS]],
    fd_read: ["wasi_snapshot_preview1", [FD, LIST, 1, OUT]],
    fd_write: ["wasi_snapshot_preview1", [FD, LIST, 1, OUT]],
  }[call] as [string, number[]]
  equal("errno", (exports[`${from}.${call}`] as (...args: number[]) => number)(...args), errno)
  equal("steps", made, steps.length)
  equal("the count", view.getUint32(OUT, true), count)
  equal("whether it still keeps something", isKept, false)
  if (byte !== undefined) {
    const right = bytes.subarray(BUFFER, BUFFER + count).filter((it) => it === byte).length
    equal("how many bytes are right", right, count)
  }
  if (port !== undefined) equal("whose it is", view.getUint32(NAME + 4, true), port)
  return wrong
}

let failed = 0
for (const [name, scene] of casesFor(scenes, process.argv.slice(2)).runs) {
  const wrong = played(scene)
  if (wrong.length > 0) failed++
  console.log(wrong.length === 0 ? `ok: ${name}` : `WRONG: ${name}\n   ${wrong.join("\n   ")}`)
}
process.exit(failed === 0 ? 0 : 1)
