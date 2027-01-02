import { expect, test } from "bun:test"
import { atomicInstruction } from "../../../kernel/shared-memory/exchange/atomic.ts"
import { copy, page, scene } from "./fixture.ts"

const HELD = 0xfedc_ba98_ffff_ffe1n
const OPERAND = 0x8345_6789_0000_01c3n
const REPLACE = 0x1234_5678_9abc_def0n
const LAST_WORD = page - BigUint64Array.BYTES_PER_ELEMENT

const FAMILIES = ["load", "store", "add", "sub", "and", "or", "xor", "exchange", "compare exchange"]
const SHAPES = [
  { type: "i32", bytes: 4 },
  { type: "i64", bytes: 8 },
  { type: "i32", bytes: 1 },
  { type: "i32", bytes: 2 },
  { type: "i64", bytes: 1 },
  { type: "i64", bytes: 2 },
  { type: "i64", bytes: 4 },
] as const
const FIRST_LOAD = 0x10

// Opcodes of the few plain instructions around the atomic one.
const LOCAL_GET = 0x20
const I64_CONST = 0x42
const WRAP = 0xa7
const EXTEND_UNSIGNED = 0xad
const ATOMIC = 0xfe
const END = 0x0b

const instructions = FAMILIES.flatMap((family, row) =>
  SHAPES.map((shape, column) => ({
    ...shape,
    family,
    opcode: FIRST_LOAD + row * SHAPES.length + column,
  })),
)
type Instruction = (typeof instructions)[number]

function operandsOf(family: string): number {
  if (family === "load") return 0
  return family === "compare exchange" ? 2 : 1
}

function resultOf({ family, type }: Instruction): number[] {
  if (family === "store") return [I64_CONST, 0]
  return type === "i32" ? [EXTEND_UNSIGNED] : []
}

/** A function (address, first, second) around this one instruction, as the engine runs it. */
function native(instruction: Instruction, memory: WebAssembly.Memory) {
  const { family, type, bytes, opcode } = instruction
  const convert = type === "i32" ? [WRAP] : []
  const operands = Array.from({ length: operandsOf(family) }, (_, at) =>
    [LOCAL_GET, at + 1].concat(convert),
  )
  const body = [0, LOCAL_GET, 0].concat(
    operands.flat(),
    [ATOMIC, opcode, Math.log2(bytes), 0],
    resultOf(instruction),
    [END],
  )
  const module = new WebAssembly.Module(
    Uint8Array.from(
      [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0].concat(
        // (func (param i32 i64 i64) (result i64))
        [1, 8, 1, 0x60, 3, 0x7f, 0x7e, 0x7e, 1, 0x7e],
        // (import "m" "m" (memory 1 1 shared))
        [2, 9, 1, 1, 0x6d, 1, 0x6d, 2, 3, 1, 1],
        [3, 2, 1, 0],
        // (export "f" (func 0))
        [7, 5, 1, 1, 0x66, 0, 0],
        [10, body.length + 2, 1, body.length],
        body,
      ),
    ),
  )
  const { exports } = new WebAssembly.Instance(module, { m: { m: memory } })
  return exports.f as (address: number, first: bigint, second: bigint) => bigint
}

test("every shape answers and stores in a mapped file as the Wasm instruction does in memory", () => {
  expect(instructions).toHaveLength(63)
  const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true })
  const plain = new DataView(memory.buffer)
  const { file, map, run, data, twin } = scene()
  const home = new DataView(file.buffer)
  const program = new DataView(data.buffer)
  let seen = 0n

  function check(instruction: Instruction, first: bigint) {
    const at = page - instruction.bytes
    plain.setBigUint64(LAST_WORD, HELD, true)
    home.setBigUint64(LAST_WORD, HELD, true)
    file.marks[file.marks.length - 1] = file.raise()
    const expected = native(instruction, memory)(at, first, REPLACE)
    const op = atomicInstruction(instruction.opcode, copy + at, first, REPLACE)
    const result = run.exchange({ ...map, seen }, file, op.onFile(file.buffer))
    seen = result.seen
    const after = plain.getBigUint64(LAST_WORD, true)
    expect({
      value: result.value,
      file: home.getBigUint64(LAST_WORD, true),
      copy: program.getBigUint64(copy + LAST_WORD, true),
      twin: program.getBigUint64(twin + LAST_WORD, true),
    }).toEqual({ value: BigInt.asUintN(64, expected), file: after, copy: after, twin: after })
  }

  for (const instruction of instructions) {
    check(instruction, BigInt.asIntN(64, OPERAND))
    // The word that is there, so that a compare exchange succeeds.
    check(instruction, HELD >> BigInt(64 - instruction.bytes * 8))
  }
})
