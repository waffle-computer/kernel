const enc = new TextEncoder()
export const I32 = 0x7f

export function uleb(value: number): number[] {
  const out: number[] = []
  do {
    const byte = value & 0x7f
    value >>>= 7
    out.push(value ? byte | 0x80 : byte)
  } while (value)
  return out
}

function sleb(value: number): number[] {
  const out: number[] = []
  for (;;) {
    const byte = value & 0x7f
    value >>= 7
    const done = (value === 0 && !(byte & 0x40)) || (value === -1 && (byte & 0x40) !== 0)
    out.push(done ? byte : byte | 0x80)
    if (done) return out
  }
}

export function wasmName(text: string): number[] {
  const raw = Array.from(enc.encode(text))
  return uleb(raw.length).concat(raw)
}

function wasmVec(items: readonly (readonly number[])[]): number[] {
  return uleb(items.length).concat(...items)
}

function wasmSection(id: number, payload: readonly number[]): number[] {
  return [id].concat(uleb(payload.length), payload)
}

export const i32Const = (n: number) => [0x41].concat(sleb(n))

export function assembleWasmModule(spec: {
  readonly types: readonly (readonly number[])[]
  readonly imports: readonly (readonly number[])[]
  readonly startTypeIndex: number
  readonly startFuncIndex: number
  readonly body: readonly number[]
  readonly fixedMemory?: boolean
  readonly dataSegments?: readonly (readonly number[])[]
}): Uint8Array<ArrayBuffer> {
  const sections = [
    wasmSection(1, wasmVec(spec.types)),
    wasmSection(2, wasmVec(spec.imports)),
    wasmSection(3, wasmVec([[spec.startTypeIndex]])),
    wasmSection(5, spec.fixedMemory ? [1, 1, 1, 1] : [1, 0, 1]),
    wasmSection(
      7,
      wasmVec([
        wasmName("memory").concat([0x02, 0]),
        wasmName("_start").concat([0x00, spec.startFuncIndex]),
      ]),
    ),
    wasmSection(10, wasmVec([uleb(spec.body.length).concat(spec.body)])),
  ]
  if (spec.dataSegments?.length) sections.push(wasmSection(11, wasmVec(spec.dataSegments)))
  return new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00].concat(...sections))
}
