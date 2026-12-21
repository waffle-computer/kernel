import { expect, test } from "bun:test"
import { WireReader } from "../browser/gpu/codec.ts"
import { HandleTable } from "../browser/gpu/handles.ts"
import { DescriptorLowering } from "../browser/gpu/lowering.ts"
import { GpuCallError, GpuProtocolError } from "../browser/gpu/protocol.ts"
import { gpuFlags } from "../tooling/gpu-stream-layout.ts"
import { gpuSchema } from "./fixtures/gpu/schema.ts"

const lower = new DescriptorLowering(new HandleTable({}, () => {}))

function decode(type: string, value: number) {
  const bytes = new Uint8Array(4)
  new DataView(bytes.buffer).setUint32(0, value, true)
  return new WireReader(bytes).type(type)
}

function checkEnum(type: string, name: string, value: number) {
  const mapped = gpuSchema.browserEnums[type]?.[name]
  expect(decode(type, value)).toBe(value)
  if (mapped === null) {
    expect(() => lower.value(type, value)).toThrow(GpuCallError)
    expect(() => lower.value(type, value)).toThrow(`Unsupported browser ${type}.${name}`)
    return
  }
  if (mapped === "@omit") {
    expect(lower.value(type, value)).toBeUndefined()
    return
  }
  expect(lower.value(type, value)).toBe(type === "enum.optional_bool" ? mapped === 1 : mapped)
}

function checkFlags(type: string, values: number[]) {
  const combined = values.reduce((mask, value) => mask | value, 0)
  for (const value of values.concat(combined, 0xffffffff)) {
    const bits = BigInt(value)
    let expected: number
    try {
      expected = gpuFlags(gpuSchema, type, bits)
    } catch {
      expect(() => lower.value(type, bits)).toThrow(GpuCallError)
      continue
    }
    expect(lower.value(type, bits)).toBe(expected)
  }
}

for (const [type, entries] of Object.entries(gpuSchema.enums)) {
  test(`replay preserves C ordinals and explicit lowering for ${type}`, () => {
    const values = Object.values(entries)
    if (type.startsWith("bitflag.")) return checkFlags(type, values)
    for (const [name, value] of Object.entries(entries)) checkEnum(type, name, value)
    const unknown = Math.max(...values) + 1
    for (const value of [0, unknown, 0xffffffff]) {
      if (values.includes(value)) continue
      expect(() => decode(type, value)).toThrow(GpuProtocolError)
      expect(() => lower.value(type, value)).toThrow(GpuProtocolError)
    }
  })
}
