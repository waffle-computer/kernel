import { gpuSchema } from "./fixtures/gpu/schema.ts"
import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import {
  completionBytes,
  decodeCall,
  outputStruct,
  WireReader,
  wireArray,
  wireObject,
} from "../browser/gpu/codec.ts"
import { gpuPayloadLayout } from "../browser/display/generated/graphics-layout.ts"
import { gpuStream } from "../browser/gpu/generated/tables.ts"
import { PayloadDirectory } from "../browser/gpu/payload.ts"
import { ServiceCredit } from "../browser/gpu/protocol.ts"
import { GpuConnection } from "../browser/gpu/scheduler.ts"
import selection from "../browser/gpu/stream.json"
import { compileSchema } from "../tooling/gpu-stream.ts"
import { gpuEnum } from "../tooling/gpu-stream-layout.ts"
import { list, record, type WireTables } from "../tooling/gpu-stream-model.ts"
import expected from "./fixtures/gpu/expected.json"
import { command, drain, handle, ring, send, settle } from "./fixtures/gpu/core-fixture.ts"
import { serviceAccess } from "./fixtures/gpu/service-access.js"
import { SubprocessBudget } from "./owned-subprocess.ts"

const packageRoot = resolve(import.meta.dir, "..")
const tables: WireTables = gpuSchema
const budget = new SubprocessBudget("gpu-wire-codegen.test.ts", 120_000)

function hexToBytes(hex: string): Uint8Array {
  return Uint8Array.from(Buffer.from(hex.replaceAll(/\s+/g, ""), "hex"))
}

function bytesToHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex")
}

function enumValue(table: string, member: string): number {
  const value = tables.enums[table]?.[member]
  if (value === undefined) throw new Error(`Missing enum value ${table}.${member}`)
  return value
}

describe("expanded W3C WebGPU browserEnums", () => {
  test("maps all standard texture formats, vertex formats, feature names and dual-source blend factors", () => {
    for (const table of ["enum.texture_format", "enum.vertex_format", "enum.blend_factor"]) {
      const entries = Object.entries(tables.browserEnums[table] ?? {})
      expect(entries.length).toBeGreaterThan(0)
      for (const [name, mapped] of entries) {
        expect(mapped, `${table}.${name} must not remain null`).not.toBeNull()
      }
    }
    expect(tables.browserEnums["enum.feature_name"]?.atomic_vec2u_min_max).toBeNull()
    expect(tables.browserEnums["enum.feature_name"]?.texture_component_swizzle).toBeNull()

    const textureSamples: readonly (readonly [string, string])[] = [
      ["R8_unorm", "r8unorm"],
      ["RG16_float", "rg16float"],
      ["RGBA32_float", "rgba32float"],
      ["RGB10_A2_unorm", "rgb10a2unorm"],
      ["RG11_B10_ufloat", "rg11b10ufloat"],
      ["stencil8", "stencil8"],
      ["depth16_unorm", "depth16unorm"],
      ["depth32_float_stencil8", "depth32float-stencil8"],
      ["BC7_RGBA_unorm", "bc7-rgba-unorm"],
      ["ETC2_RGBA8_unorm", "etc2-rgba8unorm"],
      ["EAC_R11_unorm", "eac-r11unorm"],
      ["ASTC_4x4_unorm", "astc-4x4-unorm"],
      ["ASTC_12x12_unorm_srgb", "astc-12x12-unorm-srgb"],
    ]
    for (const [key, expectedName] of textureSamples) {
      expect(gpuEnum(gpuSchema, "enum.texture_format", enumValue("enum.texture_format", key))).toBe(
        expectedName,
      )
    }

    const vertexSamples: readonly (readonly [string, string])[] = [
      ["uint8", "uint8"],
      ["uint8x4", "uint8x4"],
      ["unorm8x4", "unorm8x4"],
      ["float16", "float16"],
      ["float16x2", "float16x2"],
      ["float16x4", "float16x4"],
      ["uint32x4", "uint32x4"],
      ["sint32x4", "sint32x4"],
      ["unorm10__10__10__2", "unorm10-10-10-2"],
      ["unorm8x4_B_G_R_A", "unorm8x4-bgra"],
      ["snorm10__10__10__2", "snorm10-10-10-2"],
    ]
    for (const [key, expectedName] of vertexSamples) {
      expect(gpuEnum(gpuSchema, "enum.vertex_format", enumValue("enum.vertex_format", key))).toBe(
        expectedName,
      )
    }

    const blendSamples: readonly (readonly [string, string])[] = [
      ["src1", "src1"],
      ["one_minus_src1", "one-minus-src1"],
      ["src1_alpha", "src1-alpha"],
      ["one_minus_src1_alpha", "one-minus-src1-alpha"],
    ]
    for (const [key, expectedName] of blendSamples) {
      expect(gpuEnum(gpuSchema, "enum.blend_factor", enumValue("enum.blend_factor", key))).toBe(
        expectedName,
      )
    }

    const featureSamples: readonly (readonly [string, string])[] = [
      ["core_features_and_limits", "core-features-and-limits"],
      ["depth32_float_stencil8", "depth32float-stencil8"],
      ["texture_compression_BC_sliced_3D", "texture-compression-bc-sliced-3d"],
      ["texture_compression_ASTC_sliced_3D", "texture-compression-astc-sliced-3d"],
      ["RG11B10_ufloat_renderable", "rg11b10ufloat-renderable"],
      ["BGRA8_unorm_storage", "bgra8unorm-storage"],
      ["float32_filterable", "float32-filterable"],
      ["float32_blendable", "float32-blendable"],
      ["clip_distances", "clip-distances"],
      ["dual_source_blending", "dual-source-blending"],
      ["subgroups", "subgroups"],
      ["texture_formats_tier_1", "texture-formats-tier1"],
      ["texture_formats_tier_2", "texture-formats-tier2"],
      ["primitive_index", "primitive-index"],
      ["subgroup_size_control", "subgroup-size-control"],
      ["texture_compression_unaligned", "texture-compression-unaligned"],
    ]
    for (const [key, expectedName] of featureSamples) {
      expect(gpuEnum(gpuSchema, "enum.feature_name", enumValue("enum.feature_name", key))).toBe(
        expectedName,
      )
    }
  })

  test("preserves deliberately restricted browserEnums policy", () => {
    expect(gpuSchema.browserEnums["enum.feature_level"]?.compatibility).toBeNull()
    expect(gpuSchema.browserEnums["enum.backend_type"]?.vulkan).toBeNull()
    expect(gpuSchema.browserEnums["enum.present_mode"]?.immediate).toBeNull()
    expect(gpuSchema.browserEnums["enum.composite_alpha_mode"]?.unpremultiplied).toBeNull()
    expect(gpuSchema.browserEnums["bitflag.texture_usage"]?.transient_attachment).toBeNull()
  })

  test("replays newly mapped features, texture formats, vertex formats and dual-source blend factors end-to-end", async () => {
    const requestedDeviceDescriptors: unknown[] = []
    const createdTextureFormats: unknown[] = []
    const createdPipelines: unknown[] = []
    const nativeFeatures = new Set([
      "core-features-and-limits",
      "depth32float-stencil8",
      "rg11b10ufloat-renderable",
      "float32-filterable",
      "dual-source-blending",
      "texture-formats-tier1",
      "texture-formats-tier2",
      "subgroups",
      "texture-component-swizzle",
    ])
    const shader = {}
    const device = {
      features: nativeFeatures,
      limits: {},
      lost: new Promise(() => {}),
      destroy() {},
      addEventListener() {},
      removeEventListener() {},
      createShaderModule: () => shader,
      createTexture: (desc: { format?: unknown }) => {
        createdTextureFormats.push(desc.format)
        return { destroy() {} }
      },
      createRenderPipeline: (desc: unknown) => {
        createdPipelines.push(desc)
        return {}
      },
    }
    const adapter = {
      features: nativeFeatures,
      limits: {},
      info: { vendor: "v", architecture: "a", device: "d", description: "" },
      requestDevice: (desc?: unknown) => {
        requestedDeviceDescriptors.push(desc)
        return Promise.resolve(device)
      },
    }
    const backing = new SharedArrayBuffer(gpuPayloadLayout.byteLength)
    const commands = ring(65536)
    const replies = ring(65536, 16)
    const connection = new GpuConnection(
      commands,
      replies,
      { root: { requestAdapter: () => Promise.resolve(adapter) } },
      new ServiceCredit(),
      { access: serviceAccess(), arena: new Uint8Array(backing) },
    )
    const directory = new PayloadDirectory(backing)
    try {
      send(
        connection,
        command("instance.request_adapter", {
          result: handle(2),
          token: 1,
          receiver: handle(1),
          options: null,
        }),
      )
      await settle()
      drain(replies)

      const requiredFeatures = [
        enumValue("enum.feature_name", "depth32_float_stencil8"),
        enumValue("enum.feature_name", "RG11B10_ufloat_renderable"),
        enumValue("enum.feature_name", "dual_source_blending"),
        enumValue("enum.feature_name", "texture_formats_tier_1"),
      ]
      send(
        connection,
        command("adapter.request_device", {
          result: handle(3),
          token: 2,
          receiver: handle(2),
          descriptor: {
            next_in_chain: [],
            label: "",
            required_features: requiredFeatures,
            required_limits: null,
            default_queue: { next_in_chain: [], label: "" },
          },
        }),
      )
      await settle()
      drain(replies)
      expect(requestedDeviceDescriptors).toEqual([
        {
          label: "",
          requiredFeatures: [
            "depth32float-stencil8",
            "rg11b10ufloat-renderable",
            "dual-source-blending",
            "texture-formats-tier1",
          ],
          defaultQueue: { label: "" },
        },
      ])

      send(connection, command("adapter.get_features", { token: 3, receiver: handle(2) }))
      send(
        connection,
        command("device.has_feature", {
          token: 4,
          receiver: handle(3),
          feature: enumValue("enum.feature_name", "texture_formats_tier_2"),
        }),
      )
      send(
        connection,
        command("device.has_feature", {
          token: 5,
          receiver: handle(3),
          feature: enumValue("enum.feature_name", "texture_component_swizzle"),
        }),
      )
      const queryReplies = drain(replies)
      expect(queryReplies).toHaveLength(3)

      const featuresReply = new WireReader(queryReplies[0]!, 16).fields(
        gpuStream.completions.find((entry) => entry.name === "query-result")!.fields,
      )
      const featuresPayload = wireObject(featuresReply.payload)
      const featuresBytes = new Uint8Array(Number(featuresReply.length))
      expect(
        directory.copyOnce(
          { id: Number(featuresPayload.id), generation: Number(featuresPayload.generation) },
          featuresBytes,
          () => commands.terminal()?.reason,
          () => 0,
        ),
      ).toBe(0)
      const decodedFeatures = wireObject(new WireReader(featuresBytes).type("struct.query_108"))
      const discovered = wireArray(wireObject(decodedFeatures.features).features)
      expect(discovered).toContain(enumValue("enum.feature_name", "core_features_and_limits"))
      expect(discovered).toContain(enumValue("enum.feature_name", "depth32_float_stencil8"))
      expect(discovered).toContain(enumValue("enum.feature_name", "dual_source_blending"))
      expect(discovered).toContain(enumValue("enum.feature_name", "texture_formats_tier_1"))
      expect(discovered).toContain(enumValue("enum.feature_name", "texture_formats_tier_2"))
      expect(discovered).not.toContain(enumValue("enum.feature_name", "texture_component_swizzle"))

      const hasReply = new WireReader(queryReplies[1]!, 16).fields(
        gpuStream.completions.find((entry) => entry.name === "query-result")!.fields,
      )
      const hasPayload = wireObject(hasReply.payload)
      const hasBytes = new Uint8Array(Number(hasReply.length))
      expect(
        directory.copyOnce(
          { id: Number(hasPayload.id), generation: Number(hasPayload.generation) },
          hasBytes,
          () => commands.terminal()?.reason,
          () => 0,
        ),
      ).toBe(0)
      expect(wireObject(new WireReader(hasBytes).type("struct.query_112")).returned).toBe(true)

      const swizzleReply = new WireReader(queryReplies[2]!, 16).fields(
        gpuStream.completions.find((entry) => entry.name === "query-result")!.fields,
      )
      const swizzlePayload = wireObject(swizzleReply.payload)
      const swizzleBytes = new Uint8Array(Number(swizzleReply.length))
      expect(
        directory.copyOnce(
          { id: Number(swizzlePayload.id), generation: Number(swizzlePayload.generation) },
          swizzleBytes,
          () => commands.terminal()?.reason,
          () => 0,
        ),
      ).toBe(0)
      expect(wireObject(new WireReader(swizzleBytes).type("struct.query_112")).returned).toBe(false)

      const formatKeys = [
        "R8_unorm",
        "RG16_float",
        "RGBA32_float",
        "RGB10_A2_unorm",
        "RG11_B10_ufloat",
        "stencil8",
        "depth16_unorm",
        "depth32_float_stencil8",
        "BC7_RGBA_unorm",
        "ETC2_RGBA8_unorm",
        "ASTC_4x4_unorm",
      ] as const
      let nextHandle = 10
      for (const key of formatKeys) {
        send(
          connection,
          command("device.create_texture", {
            result: handle(nextHandle++),
            receiver: handle(3),
            descriptor: {
              next_in_chain: [],
              label: key,
              usage: 4n,
              dimension: 2,
              size: { width: 4, height: 4, depth_or_array_layers: 1 },
              format: enumValue("enum.texture_format", key),
              mip_level_count: 1,
              sample_count: 1,
              view_formats: [],
            },
          }),
        )
      }
      expect(createdTextureFormats).toEqual([
        "r8unorm",
        "rg16float",
        "rgba32float",
        "rgb10a2unorm",
        "rg11b10ufloat",
        "stencil8",
        "depth16unorm",
        "depth32float-stencil8",
        "bc7-rgba-unorm",
        "etc2-rgba8unorm",
        "astc-4x4-unorm",
      ])

      send(
        connection,
        command("device.create_shader_module", {
          result: handle(nextHandle++),
          receiver: handle(3),
          descriptor: {
            next_in_chain: [{ sType: 2, value: { code: "@vertex fn vs() {}" } }],
            label: "",
          },
        }),
      )
      const shaderHandle = handle(nextHandle - 1)
      send(
        connection,
        command("device.create_render_pipeline", {
          result: handle(nextHandle++),
          receiver: handle(3),
          descriptor: {
            next_in_chain: [],
            label: "dual-source",
            layout: null,
            vertex: {
              next_in_chain: [],
              module: shaderHandle,
              entry_point: "vs",
              constants: [],
              buffers: [
                {
                  next_in_chain: [],
                  step_mode: 1,
                  array_stride: 32n,
                  attributes: [
                    {
                      next_in_chain: [],
                      format: enumValue("enum.vertex_format", "uint8x4"),
                      offset: 0n,
                      shader_location: 0,
                    },
                    {
                      next_in_chain: [],
                      format: enumValue("enum.vertex_format", "unorm8x4"),
                      offset: 4n,
                      shader_location: 1,
                    },
                    {
                      next_in_chain: [],
                      format: enumValue("enum.vertex_format", "float16x2"),
                      offset: 8n,
                      shader_location: 2,
                    },
                    {
                      next_in_chain: [],
                      format: enumValue("enum.vertex_format", "unorm10__10__10__2"),
                      offset: 12n,
                      shader_location: 3,
                    },
                    {
                      next_in_chain: [],
                      format: enumValue("enum.vertex_format", "unorm8x4_B_G_R_A"),
                      offset: 16n,
                      shader_location: 4,
                    },
                  ],
                },
              ],
            },
            primitive: {
              next_in_chain: [],
              topology: 4,
              strip_index_format: 0,
              front_face: 1,
              cull_mode: 1,
              unclipped_depth: false,
            },
            depth_stencil: null,
            multisample: {
              next_in_chain: [],
              count: 1,
              mask: 0xffffffff,
              alpha_to_coverage_enabled: false,
            },
            fragment: {
              next_in_chain: [],
              module: shaderHandle,
              entry_point: "fs",
              constants: [],
              targets: [
                {
                  next_in_chain: [],
                  format: enumValue("enum.texture_format", "RGBA16_float"),
                  blend: {
                    color: {
                      operation: 1,
                      src_factor: enumValue("enum.blend_factor", "src1"),
                      dst_factor: enumValue("enum.blend_factor", "one_minus_src1"),
                    },
                    alpha: {
                      operation: 1,
                      src_factor: enumValue("enum.blend_factor", "src1_alpha"),
                      dst_factor: enumValue("enum.blend_factor", "one_minus_src1_alpha"),
                    },
                  },
                  write_mask: 15n,
                },
              ],
            },
          },
        }),
      )
      expect(createdPipelines).toHaveLength(1)
      expect(createdPipelines[0]).toMatchObject({
        vertex: {
          buffers: [
            {
              attributes: [
                { format: "uint8x4" },
                { format: "unorm8x4" },
                { format: "float16x2" },
                { format: "unorm10-10-10-2" },
                { format: "unorm8x4-bgra" },
              ],
            },
          ],
        },
        fragment: {
          targets: [
            {
              format: "rgba16float",
              blend: {
                color: { srcFactor: "src1", dstFactor: "one-minus-src1" },
                alpha: { srcFactor: "src1-alpha", dstFactor: "one-minus-src1-alpha" },
              },
            },
          ],
        },
      })
    } finally {
      connection.close()
    }
  })
})

describe("guest-local-future-id callback policy", () => {
  test("all six callback calls use guest-local-future-id and legacy token-as-future-id is rejected", () => {
    const callbacks = gpuSchema.calls.filter((call) => call.callback !== null)
    expect(callbacks.map((call) => call.name)).toEqual([
      "instance.request_adapter",
      "adapter.request_device",
      "device.pop_error_scope",
      "buffer.map_async",
      "shader_module.get_compilation_info",
      "queue.on_submitted_work_done",
    ])
    for (const call of callbacks) {
      expect(call.callback?.future).toBe("guest-local-future-id")
    }
    const yaml = Bun.YAML.parse(
      readFileSync(join(packageRoot, "browser/gpu/upstream/webgpu.yml"), "utf8"),
    )
    const legacy = structuredClone(selection)
    record(record(list(legacy.calls)[0]).callback).future = "token-as-future-id"
    expect(() => compileSchema(yaml, legacy)).toThrow("Invalid callback lowering")
  })
})

describe("generated waffle_gpu_wire.h C encoder/decoder round-trip", () => {
  test("compiles cleanly against pinned webgpu.h and round-trips calls, records, replies and payloads with codec.ts", async () => {
    const scratch = mkdtempSync(join(process.env.GPU_SCRATCH_ROOT ?? tmpdir(), "waffle-c-wire-"))
    const run = budget.child("c-wire-roundtrip", 90_000)
    try {
      const adapterReply = completionBytes(
        "adapter",
        7,
        0,
        { adapter: { id: 2, generation: 1 }, status: 1, message: "ok" },
        4096,
      )
      const surfaceTexReply = completionBytes(
        "surface-texture",
        8,
        0,
        { texture: { id: 42, generation: 3 }, status: 1 },
        4096,
      )
      const workReply1 = completionBytes(
        "queue-work-result",
        9,
        0,
        { status: 1, message: "" },
        4096,
      )
      const workReply2 = completionBytes(
        "queue-work-result",
        10,
        0,
        { status: 1, message: "" },
        4096,
      )
      const batchedWorkReplies = new Uint8Array(workReply1.byteLength + workReply2.byteLength)
      batchedWorkReplies.set(workReply1, 0)
      batchedWorkReplies.set(workReply2, workReply1.byteLength)
      const queryInfoPayload = new Uint8Array(
        outputStruct("query_107", {
          returned: 1,
          info: {
            next_in_chain: [],
            vendor: "google",
            architecture: "swiftshader",
            device: "cpu",
            description: "test",
            backend_type: 2,
            adapter_type: 3,
            vendor_ID: 11,
            device_ID: 22,
            subgroup_min_size: 4,
            subgroup_max_size: 32,
          },
        }),
      )
      outputStruct(
        "query_107",
        {
          returned: 1,
          info: {
            next_in_chain: [],
            vendor: "google",
            architecture: "swiftshader",
            device: "cpu",
            description: "test",
            backend_type: 2,
            adapter_type: 3,
            vendor_ID: 11,
            device_ID: 22,
            subgroup_min_size: 4,
            subgroup_max_size: 32,
          },
        },
        queryInfoPayload,
      )
      const compInfoValue = {
        next_in_chain: [],
        messages: [
          {
            next_in_chain: [],
            message: "unused var",
            type: 2,
            line_num: 3n,
            line_pos: 5n,
            offset: 18n,
            length: 4n,
          },
        ],
      }
      const compInfoPayload = new Uint8Array(outputStruct("compilation_info", compInfoValue))
      outputStruct("compilation_info", compInfoValue, compInfoPayload)

      const capabilitiesValue = {
        returned: enumValue("enum.status", "success"),
        capabilities: {
          next_in_chain: [],
          usages: 0x17n,
          formats: [
            enumValue("enum.texture_format", "BGRA8_unorm"),
            enumValue("enum.texture_format", "RGBA8_unorm"),
            enumValue("enum.texture_format", "RGBA16_float"),
          ],
          present_modes: [enumValue("enum.present_mode", "fifo")],
          alpha_modes: [
            enumValue("enum.composite_alpha_mode", "opaque"),
            enumValue("enum.composite_alpha_mode", "premultiplied"),
          ],
        },
      }
      const capabilitiesPayload = new Uint8Array(outputStruct("query_121", capabilitiesValue))
      outputStruct("query_121", capabilitiesValue, capabilitiesPayload)

      const cByteArray = (name: string, bytes: Uint8Array) =>
        `static const uint8_t ${name}[] = { ${Array.from(bytes, (b) => `${b}u`).join(", ")} };`

      const source = join(scratch, "wire_test.c")
      const binary = join(scratch, "wire_test")
      writeFileSync(
        source,
        `#include "waffle_gpu_wire.h"
#include <stdio.h>
#include <string.h>

typedef struct FakeObj {
    uint32_t kind;
    WaffleGpuHandle handle;
} FakeObj;

static WaffleGpuHandle resolve_fake(const void *obj, uint32_t kind, void *userdata) {
    (void)userdata;
    const FakeObj *fake = (const FakeObj *)obj;
    WaffleGpuHandle invalid = { 0u, 0u };
    if (fake->kind != kind) return invalid;
    return fake->handle;
}

static void print_hex(const char *label, const uint8_t *bytes, size_t len) {
    printf("%s ", label);
    for (size_t i = 0; i < len; ++i) printf("%02x", bytes[i]);
    printf("\\n");
}

${cByteArray("k_adapter_reply", adapterReply)}
${cByteArray("k_surface_tex_reply", surfaceTexReply)}
${cByteArray("k_batched_work_replies", batchedWorkReplies)}
${cByteArray("k_query_info_payload", queryInfoPayload)}
${cByteArray("k_comp_info_payload", compInfoPayload)}
${cByteArray("k_capabilities_payload", capabilitiesPayload)}

int main(void) {
    uint8_t buf[4096];
    WaffleGpuHandle root = { WAFFLE_GPU_ROOT_ID, WAFFLE_GPU_ROOT_GENERATION };
    WaffleGpuHandle adapter = { 2u, 1u };
    WaffleGpuHandle device = { 3u, 1u };
    WaffleGpuHandle surface = { 4u, 1u };
    WaffleGpuHandle queue = { 5u, 1u };
    WaffleGpuHandle shader = { 6u, 1u };
    WaffleGpuHandle pipeline = { 7u, 1u };
    WaffleGpuHandle buffer = { 10u, 1u };
    WaffleGpuHandle encoder = { 11u, 1u };
    WaffleGpuHandle cmdbuf = { 12u, 1u };

    FakeObj shader_obj = { WAFFLE_GPU_OBJECT_SHADER_MODULE, shader };
    FakeObj buffer_obj = { WAFFLE_GPU_OBJECT_BUFFER, buffer };
    FakeObj cmdbuf_obj = { WAFFLE_GPU_OBJECT_COMMAND_BUFFER, cmdbuf };
    FakeObj pipeline_obj = { WAFFLE_GPU_OBJECT_RENDER_PIPELINE, pipeline };

    /* 1. instance.request_adapter (matches golden vector 0) */
    {
        WaffleGpuWriter w = { buf, sizeof(buf), 0, 0 };
        WaffleGpuEncodeContext ctx = { &w, resolve_fake, NULL };
        waffle_gpu_encode_call_instance_request_adapter(&ctx, adapter, 1u, root, NULL);
        if (w.error) return 10;
        print_hex("request_adapter", buf, w.offset);
    }
    /* 2. instance.create_surface with WGPUSurfaceSourceWaffle chain */
    {
        WaffleGpuWriter w = { buf, sizeof(buf), 0, 0 };
        WaffleGpuEncodeContext ctx = { &w, resolve_fake, NULL };
        WGPUSurfaceSourceWaffle chain = { { NULL, (WGPUSType)WAFFLE_GPU_SURFACE_SOURCE_WAFFLE }, 7u };
        WGPUSurfaceDescriptor desc = { &chain.chain, { NULL, WGPU_STRLEN } };
        waffle_gpu_encode_call_instance_create_surface(&ctx, surface, root, &desc);
        if (w.error) return 11;
        print_hex("create_surface", buf, w.offset);
    }
    /* 3. device.create_shader_module with WGPUShaderSourceWGSL + WGPU_STRLEN */
    {
        WaffleGpuWriter w = { buf, sizeof(buf), 0, 0 };
        WaffleGpuEncodeContext ctx = { &w, resolve_fake, NULL };
        WGPUShaderSourceWGSL wgsl = { { NULL, WGPUSType_ShaderSourceWGSL }, { "abc", WGPU_STRLEN } };
        WGPUShaderModuleDescriptor desc = { &wgsl.chain, { NULL, 0u } };
        waffle_gpu_encode_call_device_create_shader_module(&ctx, shader, device, &desc);
        if (w.error) return 12;
        print_hex("create_shader", buf, w.offset);
    }
    /* 4. device.create_render_pipeline with vertex format + dual-source blend */
    {
        WaffleGpuWriter w = { buf, sizeof(buf), 0, 0 };
        WaffleGpuEncodeContext ctx = { &w, resolve_fake, NULL };
        WGPUVertexAttribute attr = { NULL, WGPUVertexFormat_Unorm10_10_10_2, 0u, 0u };
        WGPUVertexBufferLayout vb = { NULL, WGPUVertexStepMode_Vertex, 16u, 1u, &attr };
        WGPUBlendState blend = {
            { WGPUBlendOperation_Add, WGPUBlendFactor_Src1, WGPUBlendFactor_OneMinusSrc1 },
            { WGPUBlendOperation_Add, WGPUBlendFactor_Src1Alpha, WGPUBlendFactor_OneMinusSrc1Alpha }
        };
        WGPUColorTargetState target = { NULL, WGPUTextureFormat_RGBA16Float, &blend, WGPUColorWriteMask_All };
        WGPUFragmentState frag = { NULL, (WGPUShaderModule)&shader_obj, { "fs", WGPU_STRLEN }, 0u, NULL, 1u, &target };
        WGPURenderPipelineDescriptor desc = {
            NULL,
            { "pipe", 4u },
            NULL,
            { NULL, (WGPUShaderModule)&shader_obj, { NULL, WGPU_STRLEN }, 0u, NULL, 1u, &vb },
            { NULL, WGPUPrimitiveTopology_TriangleList, WGPUIndexFormat_Undefined, WGPUFrontFace_CCW, WGPUCullMode_None, 0u },
            NULL,
            { NULL, 1u, 0xffffffffu, 0u },
            &frag
        };
        waffle_gpu_encode_call_device_create_render_pipeline(&ctx, pipeline, device, &desc);
        if (w.error) return 13;
        print_hex("create_pipeline", buf, w.offset);
    }
    /* 5. queue.write_buffer with bytes span + queue.submit with array of handles */
    {
        WaffleGpuWriter w = { buf, sizeof(buf), 0, 0 };
        WaffleGpuEncodeContext ctx = { &w, resolve_fake, NULL };
        uint8_t payload[5] = { 1u, 2u, 3u, 4u, 5u };
        waffle_gpu_encode_call_queue_write_buffer(&ctx, queue, (WGPUBuffer)&buffer_obj, 8u, payload, sizeof(payload));
        if (w.error) return 14;
        print_hex("write_buffer", buf, w.offset);
    }
    {
        WaffleGpuWriter w = { buf, sizeof(buf), 0, 0 };
        WaffleGpuEncodeContext ctx = { &w, resolve_fake, NULL };
        WGPUCommandBuffer cmds[1] = { (WGPUCommandBuffer)&cmdbuf_obj };
        waffle_gpu_encode_call_queue_submit(&ctx, queue, 1u, cmds);
        if (w.error) return 15;
        print_hex("queue_submit", buf, w.offset);
    }
    /* 6. buffer.map_async with WGPU_WHOLE_MAP_SIZE */
    {
        WaffleGpuWriter w = { buf, sizeof(buf), 0, 0 };
        WaffleGpuEncodeContext ctx = { &w, resolve_fake, NULL };
        waffle_gpu_encode_call_buffer_map_async(&ctx, 9u, buffer, WGPUMapMode_Read, 16u, WGPU_WHOLE_MAP_SIZE);
        if (w.error) return 16;
        print_hex("map_async", buf, w.offset);
    }
    /* 7. nested render pass commands + encode record + release + buffer-unmap-writes */
    {
        uint8_t nested[512];
        WaffleGpuWriter nw = { nested, sizeof(nested), 0, 0 };
        WaffleGpuEncodeContext nctx = { &nw, resolve_fake, NULL };
        uint32_t dyn[2] = { 0u, 256u };
        waffle_gpu_encode_call_render_pass_encoder_set_pipeline(&nctx, (WGPURenderPipeline)&pipeline_obj);
        waffle_gpu_encode_call_render_pass_encoder_set_bind_group(&nctx, 0u, NULL, 2u, dyn);
        waffle_gpu_encode_call_render_pass_encoder_draw(&nctx, 3u, 1u, 0u, 0u);
        waffle_gpu_encode_call_render_pass_encoder_end(&nctx);
        if (nw.error) return 17;

        WaffleGpuWriter w = { buf, sizeof(buf), 0, 0 };
        waffle_gpu_encode_record_encode(&w, encoder, nested, nw.offset);
        if (w.error) return 18;
        print_hex("record_encode", buf, w.offset);

        w.offset = 0; w.error = 0;
        waffle_gpu_encode_record_release(&w, WAFFLE_GPU_OBJECT_BUFFER, buffer);
        if (w.error) return 19;
        print_hex("record_release", buf, w.offset);

        w.offset = 0; w.error = 0;
        uint8_t patch[4] = { 0xde, 0xad, 0xbe, 0xef };
        WaffleGpuWriteRange range = { 32u, patch, sizeof(patch) };
        waffle_gpu_encode_record_buffer_unmap_writes(&w, buffer, 1u, &range);
        if (w.error) return 20;
        print_hex("record_unmap_writes", buf, w.offset);
    }
    /* 8. Decode completion replies and query/compilation payloads via WaffleGpuReader */
    {
        WaffleGpuReader r = { k_adapter_reply, sizeof(k_adapter_reply), 0, 0 };
        WaffleGpuCompletionHeader hdr;
        WaffleGpuReplyAdapter rep;
        if (!waffle_gpu_read_completion_header(&r, &hdr)) return 30;
        if (hdr.kind != WAFFLE_GPU_REPLY_ADAPTER || hdr.token != 7u || hdr.status != 0) return 31;
        if (!waffle_gpu_decode_reply_adapter(&r, &rep)) return 32;
        if (rep.status != WGPURequestAdapterStatus_Success || rep.message.length != 2u || memcmp(rep.message.data, "ok", 2u) != 0) return 33;
    }
    {
        WaffleGpuReader r = { k_surface_tex_reply, sizeof(k_surface_tex_reply), 0, 0 };
        WaffleGpuCompletionHeader hdr;
        WaffleGpuReplySurfaceTexture rep;
        if (!waffle_gpu_read_completion_header(&r, &hdr)) return 34;
        if (!waffle_gpu_decode_reply_surface_texture(&r, &rep)) return 35;
        if (rep.texture.id != 42u || rep.texture.generation != 3u || rep.status != WGPUSurfaceGetCurrentTextureStatus_SuccessOptimal) return 36;
    }
    {
        WaffleGpuReader r = { k_query_info_payload, sizeof(k_query_info_payload), 0, 0 };
        WaffleGpuQueryAdapterGetInfo q;
        if (!waffle_gpu_decode_query_adapter_get_info(&r, &q)) return 37;
        if (q.returned != WGPUStatus_Success || q.info.vendorID != 11u || q.info.deviceID != 22u
            || q.info.vendor.length != 6u || memcmp(q.info.vendor.data, "google", 6u) != 0) return 38;
    }
    {
        WaffleGpuReader r = { k_comp_info_payload, sizeof(k_comp_info_payload), 0, 0 };
        uint32_t count = 0u;
        WaffleGpuDecodedCompilationMessage msg;
        if (!waffle_gpu_decode_compilation_info_header(&r, &count) || count != 1u) return 39;
        if (!waffle_gpu_decode_compilation_message(&r, &msg)) return 40;
        if (msg.type != WGPUCompilationMessageType_Warning || msg.lineNum != 3u || msg.linePos != 5u
            || msg.offset != 18u || msg.length != 4u || msg.message.length != 10u
            || memcmp(msg.message.data, "unused var", 10u) != 0) return 41;
        if (r.offset != r.length) return 42;
    }
    {
        WaffleGpuReader r = { k_capabilities_payload, sizeof(k_capabilities_payload), 0, 0 };
        WaffleGpuQuerySurfaceGetCapabilities q;
        if (!waffle_gpu_decode_query_surface_get_capabilities(&r, &q)) return 90;
        const WaffleGpuDecodedSurfaceCapabilities *c = &q.capabilities;
        if (q.returned != WGPUStatus_Success || c->usages != (WGPUTextureUsage_CopySrc | WGPUTextureUsage_CopyDst
            | WGPUTextureUsage_TextureBinding | WGPUTextureUsage_RenderAttachment)) return 91;
        if (c->formats.count != 3u || waffle_gpu_u32_array_at(c->formats, 0u) != WGPUTextureFormat_BGRA8Unorm
            || waffle_gpu_u32_array_at(c->formats, 1u) != WGPUTextureFormat_RGBA8Unorm
            || waffle_gpu_u32_array_at(c->formats, 2u) != WGPUTextureFormat_RGBA16Float) return 92;
        if (c->presentModes.count != 1u || waffle_gpu_u32_array_at(c->presentModes, 0u) != WGPUPresentMode_Fifo
            || c->alphaModes.count != 2u || waffle_gpu_u32_array_at(c->alphaModes, 0u) != WGPUCompositeAlphaMode_Opaque
            || waffle_gpu_u32_array_at(c->alphaModes, 1u) != WGPUCompositeAlphaMode_Premultiplied
            || waffle_gpu_u32_array_at(c->alphaModes, 2u) != 0u) return 93;
        WaffleGpuReader truncated = { k_capabilities_payload, sizeof(k_capabilities_payload) - 4u, 0, 0 };
        if (waffle_gpu_decode_query_surface_get_capabilities(&truncated, &q)) return 94;
    }
    {
        WaffleGpuWriter w = { buf, sizeof(buf), 0, 0 };
        WaffleGpuEncodeContext ctx = { &w, resolve_fake, NULL };
        FakeObj adapter_obj = { WAFFLE_GPU_OBJECT_ADAPTER, adapter };
        waffle_gpu_encode_call_surface_get_capabilities(&ctx, 13u, surface, (WGPUAdapter)&adapter_obj);
        if (w.error) return 95;
        print_hex("surface_capabilities", buf, w.offset);
    }
    /* 9. Nullable WGPUStringView sentinel ({NULL, WGPU_STRLEN} vs {NULL, 0} vs {"", 0}), unencodable chain rejection, and batched completion decoding */
    {
        WaffleGpuWriter w = { buf, sizeof(buf), 0, 0 };
        WaffleGpuEncodeContext ctx = { &w, resolve_fake, NULL };
        WGPUComputePipelineDescriptor cp = WGPU_COMPUTE_PIPELINE_DESCRIPTOR_INIT;
        cp.compute.module = (WGPUShaderModule)&shader_obj;
        cp.compute.entryPoint = (WGPUStringView){ NULL, WGPU_STRLEN };
        waffle_gpu_encode_call_device_create_compute_pipeline(&ctx, (WaffleGpuHandle){ 30u, 1u }, device, &cp);
        if (w.error) return 45;
        print_hex("cp_null_ep", buf, w.offset);

        cp.compute.entryPoint = (WGPUStringView){ NULL, 0u };
        w.offset = 0; w.error = 0;
        waffle_gpu_encode_call_device_create_compute_pipeline(&ctx, (WaffleGpuHandle){ 31u, 1u }, device, &cp);
        if (w.error) return 46;
        print_hex("cp_empty_null_ep", buf, w.offset);

        cp.compute.entryPoint = (WGPUStringView){ "", 0u };
        w.offset = 0; w.error = 0;
        waffle_gpu_encode_call_device_create_compute_pipeline(&ctx, (WaffleGpuHandle){ 32u, 1u }, device, &cp);
        if (w.error) return 47;
        print_hex("cp_empty_str_ep", buf, w.offset);

        WGPUTextureComponentSwizzleDescriptor swz = WGPU_TEXTURE_COMPONENT_SWIZZLE_DESCRIPTOR_INIT;
        WGPUTextureViewDescriptor tv = WGPU_TEXTURE_VIEW_DESCRIPTOR_INIT;
        tv.nextInChain = &swz.chain;
        w.offset = 0; w.error = 0;
        waffle_gpu_encode_call_texture_create_view(&ctx, (WaffleGpuHandle){ 33u, 1u }, (WaffleGpuHandle){ 20u, 1u }, &tv);
        if (!w.error) return 54;
    }
    {
        WaffleGpuReader batch = { k_batched_work_replies, sizeof(k_batched_work_replies), 0, 0 };
        WaffleGpuCompletionHeader hdr;
        WaffleGpuReader rec;
        uint32_t count = 0u;
        uint32_t expected_tokens[2] = { 9u, 10u };
        while (batch.offset < batch.length) {
            if (count >= 2u) return 48;
            if (!waffle_gpu_read_completion_record(&batch, &hdr, &rec)) return 49;
            if (hdr.kind != WAFFLE_GPU_REPLY_QUEUE_WORK_RESULT || hdr.token != expected_tokens[count]) return 50;
            WaffleGpuReplyQueueWorkResult rep;
            if (!waffle_gpu_decode_reply_queue_work_result(&rec, &rep)) return 51;
            if (rep.status != WGPUQueueWorkDoneStatus_Success || rep.message.length != 0u) return 52;
            count++;
        }
        if (count != 2u || batch.error) return 53;
    }
    /* 10. WaffleGpuReader rejects nonzero padding and truncated buffers */
    {
        uint8_t bad_pad[8] = { 1u, 0u, 1u, 0u, 0u, 0u, 0u, 0u };
        WaffleGpuReader r = { bad_pad, sizeof(bad_pad), 0, 0 };
        (void)waffle_gpu_read_u16(&r);
        (void)waffle_gpu_read_u32(&r);
        if (!r.error) return 43;
    }
    {
        uint8_t short_buf[2] = { 0u, 0u };
        WaffleGpuReader r = { short_buf, sizeof(short_buf), 0, 0 };
        (void)waffle_gpu_read_u32(&r);
        if (!r.error) return 44;
    }
    return 0;
}
`,
      )

      const compiled = await run.run(
        [
          "cc",
          "-std=c11",
          "-Wall",
          "-Wextra",
          "-Werror",
          "-Wpedantic",
          "-I",
          join(packageRoot, "browser/gpu/generated"),
          source,
          "-o",
          binary,
        ],
        { limitMs: 45_000 },
      )
      expect(compiled.stderr).toBe("")
      expect(compiled.exitCode).toBe(0)

      const executed = await run.run([binary], { limitMs: 15_000 })
      expect(executed.stderr).toBe("")
      expect(executed.exitCode).toBe(0)

      const outputs = new Map(
        executed.stdout
          .trim()
          .split("\n")
          .map((line) => {
            const [key, value] = line.split(" ")
            if (!key || !value) throw new Error(`Bad C wire output line: ${line}`)
            return [key, hexToBytes(value)] as const
          }),
      )

      const capabilitiesCall = decodeCall(outputs.get("surface_capabilities")!)
      expect(capabilitiesCall.layout.name).toBe("surface.get_capabilities")
      expect(capabilitiesCall.fields).toEqual({
        token: 13,
        receiver: { id: 4, generation: 1 },
        adapter: { id: 2, generation: 1 },
      })
      expect(bytesToHex(outputs.get("request_adapter")!)).toBe(
        expected.vectors[0]!.hex.replaceAll(/\s+/g, ""),
      )
      expect(bytesToHex(outputs.get("create_surface")!)).toBe(
        expected.vectors
          .find((v) => v.command === "instance.create_surface")!
          .hex.replaceAll(/\s+/g, ""),
      )
      expect(bytesToHex(outputs.get("create_shader")!)).toBe(
        expected.vectors
          .find((v) => v.command === "device.create_shader_module")!
          .hex.replaceAll(/\s+/g, ""),
      )

      const pipelineCall = decodeCall(outputs.get("create_pipeline")!)
      expect(pipelineCall.layout.name).toBe("device.create_render_pipeline")
      const pipelineDesc = wireObject(pipelineCall.fields.descriptor)
      expect(pipelineDesc.label).toBe("pipe")
      expect(pipelineDesc.layout).toBeNull()
      const vb = wireObject(wireArray(wireObject(pipelineDesc.vertex).buffers)[0])
      expect(wireObject(wireArray(vb.attributes)[0]).format).toBe(
        enumValue("enum.vertex_format", "unorm10__10__10__2"),
      )
      const target = wireObject(wireArray(wireObject(pipelineDesc.fragment).targets)[0])
      expect(target.format).toBe(enumValue("enum.texture_format", "RGBA16_float"))
      expect(wireObject(wireObject(target.blend).color).src_factor).toBe(
        enumValue("enum.blend_factor", "src1"),
      )

      const writeBufferCall = decodeCall(outputs.get("write_buffer")!)
      expect(writeBufferCall.layout.name).toBe("queue.write_buffer")
      expect(writeBufferCall.fields.buffer_offset).toBe(8n)
      expect(Array.from(writeBufferCall.fields.data as Uint8Array)).toEqual([1, 2, 3, 4, 5])

      const submitCall = decodeCall(outputs.get("queue_submit")!)
      expect(submitCall.layout.name).toBe("queue.submit")
      expect(submitCall.fields.commands).toEqual([{ id: 12, generation: 1 }])

      const mapCall = decodeCall(outputs.get("map_async")!)
      expect(mapCall.layout.name).toBe("buffer.map_async")
      expect(mapCall.fields.offset).toBe(16n)
      expect(mapCall.fields.size).toBe(0xffffffffffffffffn)

      const encodeRecord = outputs.get("record_encode")!
      const encodeReader = new WireReader(encodeRecord, 8)
      const encodeFields = encodeReader.fields(
        gpuStream.records.find((entry) => entry.name === "encode")!.fields,
      )
      encodeReader.finish()
      expect(encodeFields.encoder).toEqual({ id: 11, generation: 1 })
      const nestedBytes = encodeFields.commands as Uint8Array
      let offset = 0
      const nestedNames: string[] = []
      while (offset < nestedBytes.byteLength) {
        const len = new DataView(nestedBytes.buffer, nestedBytes.byteOffset + offset, 8).getUint32(
          4,
          true,
        )
        const decoded = decodeCall(nestedBytes.subarray(offset, offset + len))
        nestedNames.push(decoded.layout.name)
        offset += len
      }
      expect(nestedNames).toEqual([
        "render_pass_encoder.set_pipeline",
        "render_pass_encoder.set_bind_group",
        "render_pass_encoder.draw",
        "render_pass_encoder.end",
      ])

      const releaseReader = new WireReader(outputs.get("record_release")!, 8)
      const releaseFields = releaseReader.fields(
        gpuStream.records.find((entry) => entry.name === "release")!.fields,
      )
      releaseReader.finish()
      expect(releaseFields).toEqual({ object_kind: 14, object: { id: 10, generation: 1 } })

      const unmapReader = new WireReader(outputs.get("record_unmap_writes")!, 8)
      const unmapFields = unmapReader.fields(
        gpuStream.records.find((entry) => entry.name === "buffer-unmap-writes")!.fields,
      )
      unmapReader.finish()
      expect(unmapFields.buffer).toEqual({ id: 10, generation: 1 })
      const ranges = wireArray(unmapFields.ranges)
      expect(ranges).toHaveLength(1)
      expect(wireObject(ranges[0]).offset).toBe(32n)
      expect(Array.from(wireObject(ranges[0]).data as Uint8Array)).toEqual([0xde, 0xad, 0xbe, 0xef])

      const cpNullEp = decodeCall(outputs.get("cp_null_ep")!)
      expect(wireObject(wireObject(cpNullEp.fields.descriptor).compute).entry_point).toBeNull()
      const cpEmptyNullEp = decodeCall(outputs.get("cp_empty_null_ep")!)
      expect(wireObject(wireObject(cpEmptyNullEp.fields.descriptor).compute).entry_point).toBe("")
      const cpEmptyStrEp = decodeCall(outputs.get("cp_empty_str_ep")!)
      expect(wireObject(wireObject(cpEmptyStrEp.fields.descriptor).compute).entry_point).toBe("")

      if (process.env.WASI_SDK_PATH) {
        const wasmOut = join(scratch, "wire_test.wasm")
        const wasmCompile = await run.run(
          [
            join(process.env.WASI_SDK_PATH, "bin/clang"),
            "--target=wasm32-wasip1",
            "-std=c11",
            "-Wall",
            "-Wextra",
            "-Werror",
            "-I",
            join(packageRoot, "browser/gpu/generated"),
            source,
            "-o",
            wasmOut,
          ],
          { limitMs: 45_000 },
        )
        expect(wasmCompile.stderr).toBe("")
        expect(wasmCompile.exitCode).toBe(0)
      }
    } finally {
      await budget.removeScratch(scratch)
    }
  }, 100_000)
})
