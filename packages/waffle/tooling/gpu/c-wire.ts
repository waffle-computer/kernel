import { GpuWireType } from "../../browser/gpu/wire-names.ts"
import type { CallLayout, Field, WireTables } from "../gpu-stream-model.ts"

const Align = { U16: 2, U32: 4, U64: 8 } as const

const WirePrefix = {
  array: "array<",
  bitflag: "bitflag.",
  chain: "chain.",
  enum: "enum.",
  object: "object.",
  struct: "struct.",
} as const

const SyntheticStruct = {
  surfaceSourceWaffle: "surface_source_waffle",
  writeRange: "write_range",
} as const

function isQueryOutputStruct(name: string): boolean {
  return /^query_[0-9]+$/.test(name)
}

const ArrayOutputStruct = {
  supportedFeatures: "supported_features",
  supportedWgslFeatures: "supported_WGSL_language_features",
  compilationInfo: "compilation_info",
} as const

const RecordName = {
  release: "release",
  encode: "encode",
  renderBundle: "render-bundle",
  bufferUnmapWrites: "buffer-unmap-writes",
} as const

const MAP_ASYNC_CALL = "buffer.map_async"
const MAP_ASYNC_SIZE_FIELD = "size"
const RECEIVER_FIELD = "receiver"
const RESULT_FIELD = "result"
const TOKEN_FIELD = "token"

const eightByteWireTypes: ReadonlySet<string> = new Set([
  GpuWireType.uint64,
  GpuWireType.usize,
  GpuWireType.float64,
  GpuWireType.float64Supertype,
  GpuWireType.token,
])

function snakeId(name: string): string {
  return name.replace(/[^a-zA-Z0-9]/g, "_")
}

function macroId(name: string): string {
  return snakeId(name).toUpperCase()
}

function pascalId(name: string): string {
  return name
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1))
    .join("")
}

function camelId(name: string): string {
  const parts = name.split("_").filter(Boolean)
  const first = parts[0] ?? ""
  return (
    first.toLowerCase() +
    parts
      .slice(1)
      .map((part) => part[0]!.toUpperCase() + part.slice(1))
      .join("")
  )
}

function singularId(name: string): string {
  if (name.endsWith("ies")) return name.slice(0, -3) + "y"
  if (name.endsWith("s")) return name.slice(0, -1)
  return name
}

function wireAlign(type: string): number {
  if (type === GpuWireType.uint16) return Align.U16
  if (type.startsWith(WirePrefix.bitflag) || eightByteWireTypes.has(type)) return Align.U64
  return Align.U32
}

function cStructType(name: string): string {
  if (name === SyntheticStruct.surfaceSourceWaffle) return "WGPUSurfaceSourceWaffle"
  if (name === SyntheticStruct.writeRange) return "WaffleGpuWriteRange"
  return `WGPU${pascalId(name)}`
}

const scalarCTypes: Readonly<Record<string, string>> = {
  [GpuWireType.uint16]: "uint16_t",
  [GpuWireType.uint32]: "uint32_t",
  [GpuWireType.int32]: "int32_t",
  [GpuWireType.uint64]: "uint64_t",
  [GpuWireType.usize]: "size_t",
  [GpuWireType.float32]: "float",
  [GpuWireType.nullableFloat32]: "float",
  [GpuWireType.float64]: "double",
  [GpuWireType.float64Supertype]: "double",
  [GpuWireType.bool]: "WGPUBool",
  [GpuWireType.nullableBool]: "WGPUOptionalBool",
  [GpuWireType.string]: "WGPUStringView",
  [GpuWireType.stringWithDefaultEmpty]: "WGPUStringView",
  [GpuWireType.nullableString]: "WGPUStringView",
  [GpuWireType.outString]: "WGPUStringView",
}

function cScalarType(type: string): string {
  const direct = scalarCTypes[type]
  if (direct !== undefined) return direct
  if (type.startsWith(WirePrefix.enum)) return `WGPU${pascalId(type.slice(WirePrefix.enum.length))}`
  if (type.startsWith(WirePrefix.bitflag))
    return `WGPU${pascalId(type.slice(WirePrefix.bitflag.length))}`
  if (type.startsWith(WirePrefix.object))
    return `WGPU${pascalId(type.slice(WirePrefix.object.length))}`
  throw new Error(`Unsupported C wire type: ${type}`)
}

const scalarEncoders: Readonly<Record<string, (writer: string, expr: string) => string>> = {
  [GpuWireType.uint16]: (w, e) => `waffle_gpu_u16(${w}, ${e});`,
  [GpuWireType.uint32]: (w, e) => `waffle_gpu_u32(${w}, ${e});`,
  [GpuWireType.int32]: (w, e) => `waffle_gpu_i32(${w}, ${e});`,
  [GpuWireType.uint64]: (w, e) => `waffle_gpu_u64(${w}, ${e});`,
  [GpuWireType.usize]: (w, e) => `waffle_gpu_u64(${w}, (uint64_t)(${e}));`,
  [GpuWireType.float32]: (w, e) => `waffle_gpu_f32(${w}, ${e});`,
  [GpuWireType.nullableFloat32]: (w, e) => `waffle_gpu_f32(${w}, ${e});`,
  [GpuWireType.float64]: (w, e) => `waffle_gpu_f64(${w}, ${e});`,
  [GpuWireType.float64Supertype]: (w, e) => `waffle_gpu_f64(${w}, ${e});`,
  [GpuWireType.bool]: (w, e) => `waffle_gpu_bool(${w}, ${e});`,
  [GpuWireType.nullableBool]: (w, e) => `waffle_gpu_optional_bool(${w}, ${e});`,
  [GpuWireType.nullableString]: (w, e) => `waffle_gpu_string_view(${w}, ${e}, 1);`,
  [GpuWireType.string]: (w, e) => `waffle_gpu_string_view(${w}, ${e}, 0);`,
  [GpuWireType.stringWithDefaultEmpty]: (w, e) => `waffle_gpu_string_view(${w}, ${e}, 0);`,
  [GpuWireType.outString]: (w, e) => `waffle_gpu_string_view(${w}, ${e}, 0);`,
}

function encodeScalarExpr(type: string, expr: string, writer = "ctx->writer"): string {
  const direct = scalarEncoders[type]
  if (direct !== undefined) return direct(writer, expr)
  if (type.startsWith(WirePrefix.enum)) return `waffle_gpu_u32(${writer}, (uint32_t)(${expr}));`
  if (type.startsWith(WirePrefix.bitflag)) return `waffle_gpu_u64(${writer}, (uint64_t)(${expr}));`
  throw new Error(`Unsupported scalar encode type: ${type}`)
}

function encodeElementStmt(type: string, expr: string): string {
  if (type.startsWith(WirePrefix.struct))
    return `waffle_gpu_encode_${snakeId(type.slice(WirePrefix.struct.length))}(ctx, &${expr});`
  if (type.startsWith(WirePrefix.object)) {
    const kind = macroId(type.slice(WirePrefix.object.length))
    return `waffle_gpu_encode_handle(ctx, ${expr}, WAFFLE_GPU_OBJECT_${kind}, 0);`
  }
  return encodeScalarExpr(type, expr)
}

function encodeChainLines(tables: WireTables, structName: string): string[] {
  const extensions = tables.chains[structName] ?? []
  if (extensions.length === 0) {
    return [
      "    if (v->nextInChain != NULL) { ctx->writer->error = 1; return; }",
      "    waffle_gpu_u32(ctx->writer, 0u);",
    ]
  }
  const lines = [
    "    if (v->nextInChain == NULL) {",
    "        waffle_gpu_u32(ctx->writer, 0u);",
    "    } else if (v->nextInChain->next != NULL) {",
    "        ctx->writer->error = 1;",
    "        return;",
  ]
  for (const ext of extensions) {
    const extType = cStructType(ext.struct)
    lines.push(
      `    } else if ((uint32_t)v->nextInChain->sType == ${ext.sType}u) {`,
      "        waffle_gpu_u32(ctx->writer, 1u);",
      `        waffle_gpu_u32(ctx->writer, ${ext.sType}u);`,
      `        waffle_gpu_encode_${snakeId(ext.struct)}(ctx, (const ${extType} *)v->nextInChain);`,
    )
  }
  lines.push("    } else {", "        ctx->writer->error = 1;", "        return;", "    }")
  return lines
}

function encodeStructFieldLines(tables: WireTables, structName: string, field: Field): string[] {
  if (field.type.startsWith(WirePrefix.chain)) return encodeChainLines(tables, structName)
  const member = camelId(field.name)
  if (field.type === GpuWireType.bytes) {
    return [`    waffle_gpu_bytes(ctx->writer, v->${member}, v->${member}Size);`]
  }
  if (field.type.startsWith(WirePrefix.struct)) {
    const target = snakeId(field.type.slice(WirePrefix.struct.length))
    if (!field.optional) return [`    waffle_gpu_encode_${target}(ctx, &v->${member});`]
    return [
      `    if (v->${member} == NULL) {`,
      "        waffle_gpu_u32(ctx->writer, 0u);",
      "    } else {",
      "        waffle_gpu_u32(ctx->writer, 1u);",
      `        waffle_gpu_encode_${target}(ctx, v->${member});`,
      "    }",
    ]
  }
  if (field.type.startsWith(WirePrefix.array)) {
    const element = field.type.slice(WirePrefix.array.length, -1)
    const count = camelId(`${singularId(field.name)}_count`)
    const align = wireAlign(element)
    return [
      `    if (v->${count} > UINT32_MAX || (v->${count} > 0 && v->${member} == NULL)) { ctx->writer->error = 1; return; }`,
      `    waffle_gpu_u32(ctx->writer, (uint32_t)v->${count});`,
      `    waffle_gpu_align(ctx->writer, ${align}u);`,
      `    for (size_t i = 0; !ctx->writer->error && i < v->${count}; ++i) {`,
      `        ${encodeElementStmt(element, `v->${member}[i]`)}`,
      "    }",
    ]
  }
  if (field.type.startsWith(WirePrefix.object)) {
    const kind = macroId(field.type.slice(WirePrefix.object.length))
    const optional = field.optional ? 1 : 0
    return [
      `    waffle_gpu_encode_handle(ctx, v->${member}, WAFFLE_GPU_OBJECT_${kind}, ${optional});`,
    ]
  }
  return [`    ${encodeScalarExpr(field.type, `v->${member}`)}`]
}

function structDependencies(tables: WireTables, name: string): string[] {
  const layout = tables.structs[name]
  if (!layout) return []
  const deps: string[] = []
  for (const field of layout.fields) {
    let type = field.type
    if (type.startsWith(WirePrefix.array)) type = type.slice(WirePrefix.array.length, -1)
    if (type.startsWith(WirePrefix.struct)) deps.push(type.slice(WirePrefix.struct.length))
    if (type.startsWith(WirePrefix.chain)) {
      for (const ext of tables.chains[type.slice(WirePrefix.chain.length)] ?? [])
        deps.push(ext.struct)
    }
  }
  return deps
}

function sortedEncoderStructs(tables: WireTables): string[] {
  const names = Object.keys(tables.structs).filter((name) => !isQueryOutputStruct(name))
  const visited = new Set<string>()
  const ordered: string[] = []
  function visit(name: string): void {
    if (visited.has(name)) return
    visited.add(name)
    for (const dep of structDependencies(tables, name)) visit(dep)
    if (!isQueryOutputStruct(name)) ordered.push(name)
  }
  for (const name of names) visit(name)
  return ordered
}

function emitStructEncoders(tables: WireTables): string[] {
  const lines: string[] = []
  for (const name of sortedEncoderStructs(tables)) {
    const layout = tables.structs[name]
    if (!layout) continue
    const cType = cStructType(name)
    const fnName = `waffle_gpu_encode_${snakeId(name)}`
    lines.push(
      `static inline void ${fnName}(WaffleGpuEncodeContext *ctx, const ${cType} *v) {`,
      "    if (ctx == NULL || ctx->writer == NULL || ctx->writer->error) return;",
      "    if (v == NULL) { ctx->writer->error = 1; return; }",
      "    waffle_gpu_align(ctx->writer, 4u);",
    )
    if (name === SyntheticStruct.writeRange) {
      lines.push(
        "    waffle_gpu_u64(ctx->writer, v->offset);",
        "    waffle_gpu_bytes(ctx->writer, v->data, v->size);",
        "}",
      )
      continue
    }
    for (const field of layout.fields) lines.push(...encodeStructFieldLines(tables, name, field))
    lines.push("}")
  }
  return lines
}

function callParamDecls(field: Field): string[] {
  if (field.name === RESULT_FIELD || field.name === RECEIVER_FIELD)
    return [`WaffleGpuHandle ${field.name}`]
  if (field.name === TOKEN_FIELD && field.type === GpuWireType.token) return ["uint32_t token"]
  if (field.type === GpuWireType.bytes)
    return [`const void *${field.name}`, `size_t ${field.name}_size`]
  if (field.type.startsWith(WirePrefix.struct)) {
    const cType = cStructType(field.type.slice(WirePrefix.struct.length))
    return [`const ${cType} *${field.name}`]
  }
  if (field.type.startsWith(WirePrefix.array)) {
    const element = field.type.slice(WirePrefix.array.length, -1)
    const countName = `${singularId(field.name)}_count`
    return [`size_t ${countName}`, `const ${cScalarType(element)} *${field.name}`]
  }
  return [`${cScalarType(field.type)} ${field.name}`]
}

function encodeCallFieldLines(call: CallLayout, field: Field): string[] {
  if (field.name === RESULT_FIELD || field.name === RECEIVER_FIELD)
    return [`    waffle_gpu_write_handle_checked(ctx->writer, ${field.name});`]
  if (field.name === TOKEN_FIELD && field.type === GpuWireType.token)
    return ["    waffle_gpu_write_token_checked(ctx->writer, token);"]
  if (field.type === GpuWireType.bytes)
    return [`    waffle_gpu_bytes(ctx->writer, ${field.name}, ${field.name}_size);`]
  if (field.type.startsWith(WirePrefix.struct)) {
    const target = snakeId(field.type.slice(WirePrefix.struct.length))
    if (!field.optional) return [`    waffle_gpu_encode_${target}(ctx, ${field.name});`]
    return [
      `    if (${field.name} == NULL) {`,
      "        waffle_gpu_u32(ctx->writer, 0u);",
      "    } else {",
      "        waffle_gpu_u32(ctx->writer, 1u);",
      `        waffle_gpu_encode_${target}(ctx, ${field.name});`,
      "    }",
    ]
  }
  if (field.type.startsWith(WirePrefix.array)) {
    const element = field.type.slice(WirePrefix.array.length, -1)
    const countName = `${singularId(field.name)}_count`
    const align = wireAlign(element)
    return [
      `    if (${countName} > UINT32_MAX || (${countName} > 0 && ${field.name} == NULL)) { ctx->writer->error = 1; return; }`,
      `    waffle_gpu_u32(ctx->writer, (uint32_t)${countName});`,
      `    waffle_gpu_align(ctx->writer, ${align}u);`,
      `    for (size_t i = 0; !ctx->writer->error && i < ${countName}; ++i) {`,
      `        ${encodeElementStmt(element, `${field.name}[i]`)}`,
      "    }",
    ]
  }
  if (field.type.startsWith(WirePrefix.object)) {
    const kind = macroId(field.type.slice(WirePrefix.object.length))
    const optional = field.optional ? 1 : 0
    return [
      `    waffle_gpu_encode_handle(ctx, ${field.name}, WAFFLE_GPU_OBJECT_${kind}, ${optional});`,
    ]
  }
  if (call.name === MAP_ASYNC_CALL && field.name === MAP_ASYNC_SIZE_FIELD)
    return ["    waffle_gpu_u64(ctx->writer, waffle_gpu_map_size(size));"]
  return [`    ${encodeScalarExpr(field.type, field.name)}`]
}

function emitCallEncoders(tables: WireTables): string[] {
  const lines: string[] = []
  for (const call of tables.calls) {
    const fnName = `waffle_gpu_encode_call_${snakeId(call.name)}`
    const params = ["WaffleGpuEncodeContext *ctx"].concat(call.fields.flatMap(callParamDecls))
    lines.push(
      `static inline void ${fnName}(${params.join(", ")}) {`,
      "    if (ctx == NULL || ctx->writer == NULL || ctx->writer->error) return;",
      `    size_t _start = waffle_gpu_begin(ctx->writer, WAFFLE_GPU_OP_${macroId(call.name)});`,
    )
    for (const field of call.fields) lines.push(...encodeCallFieldLines(call, field))
    lines.push("    waffle_gpu_end(ctx->writer, _start);", "}")
  }
  return lines
}

function emitRecordEncoders(tables: WireTables): string[] {
  const names = new Set(tables.records.map((entry) => entry.name))
  for (const required of Object.values(RecordName)) {
    if (!names.has(required)) throw new Error(`Missing required record layout: ${required}`)
  }
  return [
    "static inline void waffle_gpu_encode_record_release(WaffleGpuWriter *w, uint32_t object_kind, WaffleGpuHandle object) {",
    "    if (w == NULL || w->error) return;",
    "    size_t _start = waffle_gpu_begin(w, WAFFLE_GPU_OP_RELEASE);",
    "    waffle_gpu_u32(w, object_kind);",
    "    waffle_gpu_write_handle_checked(w, object);",
    "    waffle_gpu_end(w, _start);",
    "}",
    "static inline void waffle_gpu_encode_record_encode(WaffleGpuWriter *w, WaffleGpuHandle encoder, const void *commands, size_t commands_size) {",
    "    if (w == NULL || w->error) return;",
    "    size_t _start = waffle_gpu_begin(w, WAFFLE_GPU_OP_ENCODE);",
    "    waffle_gpu_write_handle_checked(w, encoder);",
    "    waffle_gpu_bytes(w, commands, commands_size);",
    "    waffle_gpu_end(w, _start);",
    "}",
    "static inline void waffle_gpu_encode_record_render_bundle(WaffleGpuWriter *w, WaffleGpuHandle encoder, const void *commands, size_t commands_size) {",
    "    if (w == NULL || w->error) return;",
    "    size_t _start = waffle_gpu_begin(w, WAFFLE_GPU_OP_RENDER_BUNDLE);",
    "    waffle_gpu_write_handle_checked(w, encoder);",
    "    waffle_gpu_bytes(w, commands, commands_size);",
    "    waffle_gpu_end(w, _start);",
    "}",
    "static inline void waffle_gpu_encode_record_buffer_unmap_writes(WaffleGpuWriter *w, WaffleGpuHandle buffer, size_t range_count, const WaffleGpuWriteRange *ranges) {",
    "    if (w == NULL || w->error) return;",
    "    if (range_count > UINT32_MAX || (range_count > 0 && ranges == NULL)) { w->error = 1; return; }",
    "    size_t _start = waffle_gpu_begin(w, WAFFLE_GPU_OP_BUFFER_UNMAP_WRITES);",
    "    waffle_gpu_write_handle_checked(w, buffer);",
    "    waffle_gpu_u32(w, (uint32_t)range_count);",
    "    waffle_gpu_align(w, 4u);",
    "    WaffleGpuEncodeContext _ctx = { w, NULL, NULL };",
    "    for (size_t i = 0; !w->error && i < range_count; ++i) {",
    "        waffle_gpu_encode_write_range(&_ctx, &ranges[i]);",
    "    }",
    "    waffle_gpu_end(w, _start);",
    "}",
  ]
}

function replyFieldDecl(field: Field): string {
  if (field.type.startsWith(WirePrefix.object) || field.type === GpuWireType.handle)
    return `WaffleGpuHandle ${snakeId(field.name)};`
  if (field.type === GpuWireType.outString) return `WaffleGpuStringSlice ${snakeId(field.name)};`
  if (field.type.startsWith(WirePrefix.enum))
    return `${cScalarType(field.type)} ${snakeId(field.name)};`
  if (field.type === GpuWireType.uint32) return `uint32_t ${snakeId(field.name)};`
  throw new Error(`Unsupported completion field type: ${field.type}`)
}

function decodeReplyFieldStmt(field: Field): string {
  const member = snakeId(field.name)
  if (field.type.startsWith(WirePrefix.object) || field.type === GpuWireType.handle)
    return `out->${member} = waffle_gpu_read_handle(r, ${field.optional ? 1 : 0});`
  if (field.type === GpuWireType.outString) return `out->${member} = waffle_gpu_read_string(r, 0);`
  if (field.type.startsWith(WirePrefix.enum))
    return `out->${member} = (${cScalarType(field.type)})waffle_gpu_read_u32(r);`
  if (field.type === GpuWireType.uint32) return `out->${member} = waffle_gpu_read_u32(r);`
  throw new Error(`Unsupported completion field decode: ${field.type}`)
}

function emitCompletionDecoders(tables: WireTables): string[] {
  const lines: string[] = []
  for (const entry of tables.completions) {
    const structType = `WaffleGpuReply${pascalId(entry.name)}`
    const fnName = `waffle_gpu_decode_reply_${snakeId(entry.name)}`
    const decls = entry.fields.length
      ? entry.fields.map((field) => `    ${replyFieldDecl(field)}`)
      : ["    uint8_t _unused;"]
    lines.push(`typedef struct ${structType} {`, ...decls, `} ${structType};`)
    lines.push(
      `static inline int ${fnName}(WaffleGpuReader *r, ${structType} *out) {`,
      "    if (r == NULL || out == NULL || r->error) return 0;",
    )
    if (entry.fields.length === 0) lines.push("    (void)out;")
    for (const field of entry.fields) lines.push(`    ${decodeReplyFieldStmt(field)}`)
    lines.push("    waffle_gpu_read_finish(r);", "    return !r->error;", "}")
  }
  return lines
}

function emitLimitsDecoder(tables: WireTables): string[] {
  const layout = tables.structs.limits
  if (!layout) throw new Error("Missing limits struct")
  const lines = [
    "static inline int waffle_gpu_decode_limits(WaffleGpuReader *r, WGPULimits *out) {",
    "    if (r == NULL || out == NULL || r->error) return 0;",
    "    waffle_gpu_read_align(r, 4u);",
  ]
  for (const field of layout.fields) {
    if (field.type.startsWith(WirePrefix.chain)) {
      lines.push(
        "    if (waffle_gpu_read_u32(r) != 0u) { r->error = 1; return 0; }",
        "    out->nextInChain = NULL;",
      )
      continue
    }
    const member = camelId(field.name)
    if (field.type === GpuWireType.uint64) {
      lines.push(`    out->${member} = waffle_gpu_read_u64(r);`)
      continue
    }
    if (field.type === GpuWireType.uint32) {
      lines.push(`    out->${member} = waffle_gpu_read_u32(r);`)
      continue
    }
    throw new Error(`Unsupported limits field type: ${field.type}`)
  }
  lines.push("    return !r->error;", "}")
  return lines
}

/** One scalar or enum-array member of an output struct whose arrays stay views into the reply. */
function surfaceCapabilityMember(field: Field): { decl: string; stmt: string } {
  const member = camelId(field.name)
  if (field.type.startsWith(WirePrefix.bitflag)) {
    const cType = cScalarType(field.type)
    return {
      decl: `${cType} ${member};`,
      stmt: `out->${member} = (${cType})waffle_gpu_read_u64(r);`,
    }
  }
  if (field.type.startsWith(`${WirePrefix.array}${WirePrefix.enum}`))
    return {
      decl: `WaffleGpuU32Array ${member};`,
      stmt: `out->${member} = waffle_gpu_read_u32_array(r);`,
    }
  throw new Error(`Unsupported surface capabilities field type: ${field.type}`)
}

function emitSurfaceCapabilitiesDecoder(tables: WireTables): string[] {
  const layout = tables.structs.surface_capabilities
  if (!layout) throw new Error("Missing surface_capabilities struct")
  const [chain, ...fields] = layout.fields
  if (!chain?.type.startsWith(WirePrefix.chain))
    throw new Error("Missing surface_capabilities chain")
  const members = fields.map(surfaceCapabilityMember)
  return [
    "typedef struct WaffleGpuU32Array {",
    "    const uint8_t *data;",
    "    uint32_t count;",
    "} WaffleGpuU32Array;",
    "static inline WaffleGpuU32Array waffle_gpu_read_u32_array(WaffleGpuReader *r) {",
    "    WaffleGpuU32Array a = { NULL, 0u };",
    "    uint32_t count = waffle_gpu_read_u32(r);",
    "    waffle_gpu_read_align(r, 4u);",
    "    if (r->error || count > (r->length - r->offset) / 4u) { r->error = 1; return a; }",
    "    a.data = r->data + r->offset;",
    "    a.count = count;",
    "    r->offset += (size_t)count * 4u;",
    "    return a;",
    "}",
    "static inline uint32_t waffle_gpu_u32_array_at(WaffleGpuU32Array a, uint32_t i) {",
    "    if (i >= a.count) return 0u;",
    "    const uint8_t *p = a.data + (size_t)i * 4u;",
    "    return (uint32_t)p[0] | ((uint32_t)p[1] << 8u) | ((uint32_t)p[2] << 16u) | ((uint32_t)p[3] << 24u);",
    "}",
    "typedef struct WaffleGpuDecodedSurfaceCapabilities {",
    ...members.map((item) => `    ${item.decl}`),
    "} WaffleGpuDecodedSurfaceCapabilities;",
    "static inline int waffle_gpu_decode_surface_capabilities(WaffleGpuReader *r, WaffleGpuDecodedSurfaceCapabilities *out) {",
    "    if (r == NULL || out == NULL || r->error) return 0;",
    "    waffle_gpu_read_align(r, 4u);",
    "    if (waffle_gpu_read_u32(r) != 0u) { r->error = 1; return 0; }",
    ...members.map((item) => `    ${item.stmt}`),
    "    return !r->error;",
    "}",
  ]
}

function emitOutputStructDecoders(tables: WireTables): string[] {
  const lines = emitLimitsDecoder(tables).concat(emitSurfaceCapabilitiesDecoder(tables))
  lines.push(
    "typedef struct WaffleGpuDecodedAdapterInfo {",
    "    WaffleGpuStringSlice vendor;",
    "    WaffleGpuStringSlice architecture;",
    "    WaffleGpuStringSlice device;",
    "    WaffleGpuStringSlice description;",
    "    WGPUBackendType backendType;",
    "    WGPUAdapterType adapterType;",
    "    uint32_t vendorID;",
    "    uint32_t deviceID;",
    "    uint32_t subgroupMinSize;",
    "    uint32_t subgroupMaxSize;",
    "} WaffleGpuDecodedAdapterInfo;",
    "static inline int waffle_gpu_decode_adapter_info(WaffleGpuReader *r, WaffleGpuDecodedAdapterInfo *out) {",
    "    if (r == NULL || out == NULL || r->error) return 0;",
    "    waffle_gpu_read_align(r, 4u);",
    "    if (waffle_gpu_read_u32(r) != 0u) { r->error = 1; return 0; }",
    "    out->vendor = waffle_gpu_read_string(r, 0);",
    "    out->architecture = waffle_gpu_read_string(r, 0);",
    "    out->device = waffle_gpu_read_string(r, 0);",
    "    out->description = waffle_gpu_read_string(r, 0);",
    "    out->backendType = (WGPUBackendType)waffle_gpu_read_u32(r);",
    "    out->adapterType = (WGPUAdapterType)waffle_gpu_read_u32(r);",
    "    out->vendorID = waffle_gpu_read_u32(r);",
    "    out->deviceID = waffle_gpu_read_u32(r);",
    "    out->subgroupMinSize = waffle_gpu_read_u32(r);",
    "    out->subgroupMaxSize = waffle_gpu_read_u32(r);",
    "    return !r->error;",
    "}",
    "typedef struct WaffleGpuDecodedCompilationMessage {",
    "    WaffleGpuStringSlice message;",
    "    WGPUCompilationMessageType type;",
    "    uint64_t lineNum;",
    "    uint64_t linePos;",
    "    uint64_t offset;",
    "    uint64_t length;",
    "} WaffleGpuDecodedCompilationMessage;",
    "static inline int waffle_gpu_decode_compilation_message(WaffleGpuReader *r, WaffleGpuDecodedCompilationMessage *out) {",
    "    if (r == NULL || out == NULL || r->error) return 0;",
    "    waffle_gpu_read_align(r, 4u);",
    "    if (waffle_gpu_read_u32(r) != 0u) { r->error = 1; return 0; }",
    "    out->message = waffle_gpu_read_string(r, 0);",
    "    out->type = (WGPUCompilationMessageType)waffle_gpu_read_u32(r);",
    "    out->lineNum = waffle_gpu_read_u64(r);",
    "    out->linePos = waffle_gpu_read_u64(r);",
    "    out->offset = waffle_gpu_read_u64(r);",
    "    out->length = waffle_gpu_read_u64(r);",
    "    return !r->error;",
    "}",
    "static inline int waffle_gpu_decode_compilation_info_header(WaffleGpuReader *r, uint32_t *out_count) {",
    "    if (r == NULL || out_count == NULL || r->error) return 0;",
    "    waffle_gpu_read_align(r, 4u);",
    "    if (waffle_gpu_read_u32(r) != 0u) { r->error = 1; return 0; }",
    "    *out_count = waffle_gpu_read_u32(r);",
    "    waffle_gpu_read_align(r, 4u);",
    "    return !r->error;",
    "}",
    "static inline int waffle_gpu_decode_supported_features_header(WaffleGpuReader *r, uint32_t *out_count) {",
    "    if (r == NULL || out_count == NULL || r->error) return 0;",
    "    waffle_gpu_read_align(r, 4u);",
    "    *out_count = waffle_gpu_read_u32(r);",
    "    waffle_gpu_read_align(r, 4u);",
    "    return !r->error;",
    "}",
  )
  return lines
}

function emitQueryFieldDecode(field: Field): { decl: string; stmt: string } {
  const member = snakeId(field.name)
  if (field.type === GpuWireType.bool)
    return { decl: `WGPUBool ${member};`, stmt: `out->${member} = waffle_gpu_read_bool(r);` }
  if (field.type.startsWith(WirePrefix.enum)) {
    const cType = cScalarType(field.type)
    return {
      decl: `${cType} ${member};`,
      stmt: `out->${member} = (${cType})waffle_gpu_read_u32(r);`,
    }
  }
  if (field.type === "struct.limits")
    return { decl: `WGPULimits ${member};`, stmt: `waffle_gpu_decode_limits(r, &out->${member});` }
  if (field.type === "struct.adapter_info")
    return {
      decl: `WaffleGpuDecodedAdapterInfo ${member};`,
      stmt: `waffle_gpu_decode_adapter_info(r, &out->${member});`,
    }
  if (field.type === "struct.surface_capabilities")
    return {
      decl: `WaffleGpuDecodedSurfaceCapabilities ${member};`,
      stmt: `waffle_gpu_decode_surface_capabilities(r, &out->${member});`,
    }
  throw new Error(`Unsupported query output field: ${field.type}`)
}

function isFeatureListQuery(fields: readonly Field[]): boolean {
  return (
    fields.length === 1 &&
    (fields[0]?.type === `struct.${ArrayOutputStruct.supportedFeatures}` ||
      fields[0]?.type === `struct.${ArrayOutputStruct.supportedWgslFeatures}`)
  )
}

function emitQueryDecoders(tables: WireTables): string[] {
  const lines: string[] = []
  for (const call of tables.calls) {
    if (!call.output) continue
    const fnBase = `waffle_gpu_decode_query_${snakeId(call.name)}`
    if (isFeatureListQuery(call.output.fields)) {
      lines.push(
        `static inline int ${fnBase}_header(WaffleGpuReader *r, uint32_t *out_count) {`,
        "    return waffle_gpu_decode_supported_features_header(r, out_count);",
        "}",
      )
      continue
    }
    const structType = `WaffleGpuQuery${pascalId(call.name)}`
    const decoded = call.output.fields.map(emitQueryFieldDecode)
    lines.push(
      `typedef struct ${structType} {`,
      ...decoded.map((item) => `    ${item.decl}`),
      `} ${structType};`,
      `static inline int ${fnBase}(WaffleGpuReader *r, ${structType} *out) {`,
      "    if (r == NULL || out == NULL || r->error) return 0;",
      ...decoded.map((item) => `    ${item.stmt}`),
      "    if (!r->error && r->offset != r->length) r->error = 1;",
      "    return !r->error;",
      "}",
    )
  }
  return lines
}

const cWirePrologue = `typedef struct WaffleGpuHandle {
    uint32_t id;
    uint32_t generation;
} WaffleGpuHandle;

typedef struct WaffleGpuWriteRange {
    uint64_t offset;
    const uint8_t *data;
    size_t size;
} WaffleGpuWriteRange;

#ifndef WAFFLE_GPU_SURFACE_SOURCE_WAFFLE_DEFINED
#define WAFFLE_GPU_SURFACE_SOURCE_WAFFLE_DEFINED
typedef struct WGPUSurfaceSourceWaffle {
    WGPUChainedStruct chain;
    uint32_t surfaceId;
} WGPUSurfaceSourceWaffle;
#endif

typedef WaffleGpuHandle (*WaffleGpuResolveHandleFn)(const void *object, uint32_t object_kind, void *userdata);

typedef struct WaffleGpuEncodeContext {
    WaffleGpuWriter *writer;
    WaffleGpuResolveHandleFn resolve_handle;
    void *userdata;
} WaffleGpuEncodeContext;

static inline void waffle_gpu_i32(WaffleGpuWriter *w, int32_t v) {
    waffle_gpu_u32(w, (uint32_t)v);
}

static inline void waffle_gpu_bool(WaffleGpuWriter *w, WGPUBool v) {
    waffle_gpu_u32(w, v ? 1u : 0u);
}

static inline void waffle_gpu_optional_bool(WaffleGpuWriter *w, WGPUOptionalBool v) {
    if ((uint32_t)v > 2u) { w->error = 1; return; }
    waffle_gpu_u32(w, (uint32_t)v);
}

static inline void waffle_gpu_bytes(WaffleGpuWriter *w, const void *data, size_t size) {
    if (w->error || size > UINT32_MAX || (size > 0 && data == NULL)) { w->error = 1; return; }
    waffle_gpu_u32(w, (uint32_t)size);
    if (w->error || size == 0) return;
    if (size > w->capacity - w->offset) { w->error = 1; return; }
    memcpy(w->data + w->offset, data, size);
    w->offset += size;
}

static inline void waffle_gpu_string_view(WaffleGpuWriter *w, WGPUStringView v, int nullable) {
    if (w->error) return;
    if (v.data == NULL) {
        if (v.length == WGPU_STRLEN) {
            if (nullable) { waffle_gpu_u32(w, UINT32_MAX); return; }
            waffle_gpu_string(w, "", 0u);
            return;
        }
        if (v.length == 0u) {
            waffle_gpu_string(w, "", 0u);
            return;
        }
        w->error = 1;
        return;
    }
    size_t len = (v.length == WGPU_STRLEN) ? strlen(v.data) : v.length;
    if (len >= UINT32_MAX) { w->error = 1; return; }
    waffle_gpu_string(w, v.data, (uint32_t)len);
}

static inline void waffle_gpu_write_handle_checked(WaffleGpuWriter *w, WaffleGpuHandle h) {
    if (w->error || h.id == 0u || h.generation == 0u) { w->error = 1; return; }
    waffle_gpu_handle(w, h.id, h.generation);
}

static inline void waffle_gpu_write_token_checked(WaffleGpuWriter *w, uint32_t token) {
    if (w->error || token == 0u) { w->error = 1; return; }
    waffle_gpu_token(w, token);
}

static inline void waffle_gpu_encode_handle(WaffleGpuEncodeContext *ctx, const void *object, uint32_t object_kind, int optional) {
    if (ctx->writer->error) return;
    if (object == NULL) {
        if (optional) { waffle_gpu_handle(ctx->writer, 0u, 0u); return; }
        ctx->writer->error = 1;
        return;
    }
    if (ctx->resolve_handle == NULL) { ctx->writer->error = 1; return; }
    WaffleGpuHandle h = ctx->resolve_handle(object, object_kind, ctx->userdata);
    waffle_gpu_write_handle_checked(ctx->writer, h);
}

typedef struct WaffleGpuReader {
    const uint8_t *data;
    size_t length;
    size_t offset;
    int error;
} WaffleGpuReader;

typedef struct WaffleGpuStringSlice {
    const char *data;
    uint32_t length;
    int is_null;
} WaffleGpuStringSlice;

typedef struct WaffleGpuBytesSlice {
    const uint8_t *data;
    uint32_t length;
} WaffleGpuBytesSlice;

typedef struct WaffleGpuCompletionHeader {
    uint16_t kind;
    uint16_t flags;
    uint32_t length;
    uint32_t token;
    int32_t status;
} WaffleGpuCompletionHeader;

static inline uint8_t waffle_gpu_read_u8(WaffleGpuReader *r) {
    if (r->error || r->offset >= r->length) { r->error = 1; return 0u; }
    return r->data[r->offset++];
}

static inline void waffle_gpu_read_align(WaffleGpuReader *r, size_t alignment) {
    while (!r->error && (r->offset % alignment) != 0u) {
        if (waffle_gpu_read_u8(r) != 0u) { r->error = 1; return; }
    }
}

static inline uint16_t waffle_gpu_read_u16(WaffleGpuReader *r) {
    waffle_gpu_read_align(r, 2u);
    if (r->error || r->length - r->offset < 2u) { r->error = 1; return 0u; }
    uint16_t v = (uint16_t)r->data[r->offset] | (uint16_t)((uint16_t)r->data[r->offset + 1u] << 8u);
    r->offset += 2u;
    return v;
}

static inline uint32_t waffle_gpu_read_u32(WaffleGpuReader *r) {
    waffle_gpu_read_align(r, 4u);
    if (r->error || r->length - r->offset < 4u) { r->error = 1; return 0u; }
    uint32_t v = (uint32_t)r->data[r->offset]
        | ((uint32_t)r->data[r->offset + 1u] << 8u)
        | ((uint32_t)r->data[r->offset + 2u] << 16u)
        | ((uint32_t)r->data[r->offset + 3u] << 24u);
    r->offset += 4u;
    return v;
}

static inline int32_t waffle_gpu_read_i32(WaffleGpuReader *r) {
    return (int32_t)waffle_gpu_read_u32(r);
}

static inline uint64_t waffle_gpu_read_u64(WaffleGpuReader *r) {
    waffle_gpu_read_align(r, 8u);
    if (r->error || r->length - r->offset < 8u) { r->error = 1; return 0u; }
    uint64_t v = 0u;
    for (unsigned i = 0; i < 8u; ++i) v |= ((uint64_t)r->data[r->offset + i]) << (8u * i);
    r->offset += 8u;
    return v;
}

static inline float waffle_gpu_read_f32(WaffleGpuReader *r) {
    uint32_t bits = waffle_gpu_read_u32(r);
    float v = 0.0f;
    memcpy(&v, &bits, sizeof(v));
    return v;
}

static inline double waffle_gpu_read_f64(WaffleGpuReader *r) {
    uint64_t bits = waffle_gpu_read_u64(r);
    double v = 0.0;
    memcpy(&v, &bits, sizeof(v));
    return v;
}

static inline WGPUBool waffle_gpu_read_bool(WaffleGpuReader *r) {
    uint32_t v = waffle_gpu_read_u32(r);
    if (v > 1u) { r->error = 1; return 0u; }
    return v;
}

static inline WaffleGpuHandle waffle_gpu_read_handle(WaffleGpuReader *r, int optional) {
    WaffleGpuHandle h = { 0u, 0u };
    h.id = waffle_gpu_read_u32(r);
    h.generation = waffle_gpu_read_u32(r);
    if (r->error) return h;
    if (h.id == 0u && h.generation == 0u && optional) return h;
    if (h.id == 0u || h.generation == 0u) r->error = 1;
    return h;
}

static inline WaffleGpuStringSlice waffle_gpu_read_string(WaffleGpuReader *r, int nullable) {
    WaffleGpuStringSlice s = { NULL, 0u, 0 };
    uint32_t len = waffle_gpu_read_u32(r);
    if (r->error) return s;
    if (len == UINT32_MAX && nullable) { s.is_null = 1; return s; }
    if (len == UINT32_MAX || len > r->length - r->offset) { r->error = 1; return s; }
    s.data = (const char *)(r->data + r->offset);
    s.length = len;
    r->offset += len;
    waffle_gpu_read_align(r, 4u);
    return s;
}

static inline WaffleGpuBytesSlice waffle_gpu_read_bytes(WaffleGpuReader *r) {
    WaffleGpuBytesSlice s = { NULL, 0u };
    uint32_t len = waffle_gpu_read_u32(r);
    if (r->error || len > r->length - r->offset) { r->error = 1; return s; }
    s.data = r->data + r->offset;
    s.length = len;
    r->offset += len;
    return s;
}

static inline int waffle_gpu_read_completion_header(WaffleGpuReader *r, WaffleGpuCompletionHeader *out) {
    if (r == NULL || out == NULL || r->error) return 0;
    size_t start = r->offset;
    out->kind = waffle_gpu_read_u16(r);
    out->flags = waffle_gpu_read_u16(r);
    out->length = waffle_gpu_read_u32(r);
    out->token = waffle_gpu_read_u32(r);
    out->status = waffle_gpu_read_i32(r);
    if (r->error || out->flags != 0u || out->length < WAFFLE_GPU_COMPLETION_HEADER_SIZE
        || (out->length % 8u) != 0u || out->length > r->length - start) {
        r->error = 1;
        return 0;
    }
    return 1;
}

static inline int waffle_gpu_read_completion_record(
    WaffleGpuReader *batch,
    WaffleGpuCompletionHeader *out,
    WaffleGpuReader *record_reader
) {
    if (batch == NULL || out == NULL || record_reader == NULL || batch->error) return 0;
    size_t start = batch->offset;
    if (!waffle_gpu_read_completion_header(batch, out)) return 0;
    record_reader->data = batch->data + start;
    record_reader->length = out->length;
    record_reader->offset = WAFFLE_GPU_COMPLETION_HEADER_SIZE;
    record_reader->error = 0;
    batch->offset = start + out->length;
    return 1;
}

static inline void waffle_gpu_read_finish(WaffleGpuReader *r) {
    waffle_gpu_read_align(r, 8u);
    if (!r->error && r->offset != r->length) r->error = 1;
}`

/** Emits the checked C11/C++20 wire encoder and decoder header directly from compiled WireTables. */
export function cWireHeader(tables: WireTables, digest: string): string {
  const sections = [
    cWirePrologue,
    emitStructEncoders(tables).join("\n"),
    emitCallEncoders(tables).join("\n"),
    emitRecordEncoders(tables).join("\n"),
    emitCompletionDecoders(tables).join("\n"),
    emitOutputStructDecoders(tables).join("\n"),
    emitQueryDecoders(tables).join("\n"),
  ]
  return `/* Generated by tooling/gpu-stream.ts. Do not edit.
 * YAML: BSD-3-Clause, webgpu-native/webgpu-headers a1dc77409bb2b8bd80540cbf4b8db219e123e909.
 * Checked C wire encoders and decoders over pinned <webgpu/webgpu.h> structs.
 * Input digest: ${digest}
 */
#ifndef WAFFLE_GPU_WIRE_H
#define WAFFLE_GPU_WIRE_H
#include <stddef.h>
#include <stdint.h>
#include <string.h>
#ifndef WEBGPU_H_
#include "../upstream/webgpu.h"
#endif
#include "waffle_gpu_stream.h"
#ifdef __cplusplus
extern "C" {
#endif
${sections.join("\n\n")}
#ifdef __cplusplus
}
#endif
#endif
`
}
