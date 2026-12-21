import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { expect, setDefaultTimeout, test } from "bun:test"
import { instantiate, type BufferExports } from "../browser/net/network.buffer.js"
import { patchNetworkBuffer } from "../tooling/build-network.js"
import { CHILD_LIMIT_MS, SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

setDefaultTimeout(SUBPROCESS_TEST_MS)

const WASM_PAGE_BYTES = 65_536
const INITIAL_WASM_PAGES = 17
const INITIAL_WASM_BYTES = INITIAL_WASM_PAGES * WASM_PAGE_BYTES
const METADATA_PAGES = 21
const SLAB_PAGES = 65
const ENVELOPE_PAGES = 16_384
const ENVELOPE_BYTES = ENVELOPE_PAGES * WASM_PAGE_BYTES
const IPHONE_BUDGET_BYTES = 512 * 1024 * 1024
const CUSTOM_BUDGET_BYTES = 32 * 1024 * 1024
const EXPLICIT_VIEW_ARGUMENTS = 3
const EXPECTED_BUFFER_VIEWS = 9
const BUFFER_VIEW_TARGETS = new Set(["buffer", "nextBuffer"])

const HOST_IMPORTS = { waffle_tcp_host: { io: () => -10 } } as const
const TYPED_VIEW_PATTERN =
  /\bnew\s+(?:(?:Int|Uint|BigInt|BigUint)(?:8|16|32|64)|Float(?:32|64)|Uint8Clamped)Array\s*\(([^)]*)\)|\bnew\s+DataView\s*\(([^)]*)\)/g

const ROOT_URL = new URL("../index.ts", import.meta.url).href
const BUFFER_URL = fileURLToPath(new URL("../browser/net/network.buffer.js", import.meta.url))
const HELPER_URL = new URL("../browser/net/helper.ts", import.meta.url).href
const HOST_URL = new URL("../browser/net/host.ts", import.meta.url).href
const RING_URL = new URL("../browser/net/ring.ts", import.meta.url).href
const FS_WORKER_URL = new URL("../browser/fs-worker.ts", import.meta.url).href

function makeBinaryenFixture(initialBytes = INITIAL_WASM_BYTES): string {
  return [
    "function instantiate(info) {",
    "  var bufferView;",
    "  function wasm2js_memory_copy(dest, source, size) {",
    "    bufferView.copyWithin(dest, source, source + size);",
    "  }",
    "  function wasm2js_memory_fill(dest, value, size) {",
    "    bufferView.fill(value, dest, dest + size);",
    "  }",
    "function asmFunc(imports) {",
    ` var buffer = new ArrayBuffer(${initialBytes});`,
    " var HEAP8 = new Int8Array(buffer);",
    " var HEAP16 = new Int16Array(buffer);",
    " var HEAP32 = new Int32Array(buffer);",
    " var HEAPU8 = new Uint8Array(buffer);",
    " var HEAPU16 = new Uint16Array(buffer);",
    " var HEAPU32 = new Uint32Array(buffer);",
    " var HEAPF32 = new Float32Array(buffer);",
    " var HEAPF64 = new Float64Array(buffer);",
    " bufferView = HEAPU8;",
    " function __wasm_memory_size() {",
    "  return buffer.byteLength >> 16;",
    " }",
    " ",
    " function __wasm_memory_grow(pagesToAdd) {",
    "  pagesToAdd = pagesToAdd | 0;",
    "  var oldPages = __wasm_memory_size() | 0;",
    "  var newPages = oldPages + pagesToAdd | 0;",
    "  if ((oldPages < newPages) && (newPages < 65536)) {",
    "   var newBuffer = new ArrayBuffer(newPages << 16);",
    "   var newHEAP8 = new Int8Array(newBuffer);",
    "   newHEAP8.set(HEAP8);",
    "   HEAP8 = new Int8Array(newBuffer);",
    "   HEAP16 = new Int16Array(newBuffer);",
    "   HEAP32 = new Int32Array(newBuffer);",
    "   HEAPU8 = new Uint8Array(newBuffer);",
    "   HEAPU16 = new Uint16Array(newBuffer);",
    "   HEAPU32 = new Uint32Array(newBuffer);",
    "   HEAPF32 = new Float32Array(newBuffer);",
    "   HEAPF64 = new Float64Array(newBuffer);",
    "   buffer = newBuffer;",
    "   bufferView = HEAPU8;",
    "  }",
    "  return oldPages;",
    " }",
    " ",
    " return {",
    '  "memory": Object.create(Object.prototype, {',
    '   "grow": {',
    '    "value": __wasm_memory_grow',
    "   }, ",
    '   "buffer": {',
    '    "get": function () {',
    "     return buffer;",
    "    }",
    "    ",
    "   }",
    "  }), ",
    '  "noop": function() { return wasm2js_memory_copy(0, 0, 0) | wasm2js_memory_fill(0, 0, 0); }',
    " };",
    "}",
    "",
    "  return asmFunc(info);",
    "}",
    "",
  ].join("\n")
}

function callExport(exports: BufferExports, name: string): number {
  const fn = exports[name]
  if (typeof fn !== "function") throw new Error(`Missing export ${name}`)
  const value: unknown = fn()
  if (typeof value !== "number") throw new Error(`Non-numeric return from ${name}`)
  return value
}

function assertAllExplicitBufferViews(source: string): number {
  let count = 0
  for (const match of source.matchAll(TYPED_VIEW_PATTERN)) {
    const rawArgs = match[1] ?? match[2] ?? ""
    const args = rawArgs
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part.length > 0)
    const target = args[0]
    if (target === undefined || !BUFFER_VIEW_TARGETS.has(target)) continue
    expect(args.length, match[0]).toBe(EXPLICIT_VIEW_ARGUMENTS)
    count++
  }
  return count
}

function runIsolated(script: string): Record<string, unknown> {
  const output = execFileSync(process.execPath, ["--eval", script], {
    encoding: "utf8",
    timeout: CHILD_LIMIT_MS,
  })
  const lines = output.trim().split("\n")
  return JSON.parse(lines[lines.length - 1]!) as Record<string, unknown>
}

test("patchNetworkBuffer transforms valid Binaryen 132 output with explicit-length views", () => {
  const patched = patchNetworkBuffer(makeBinaryenFixture())
  expect(patched.startsWith("function instantiate(info, options) {")).toBe(true)
  expect(patched).toContain("function asmFunc(imports, options) {")
  expect(patched.trimEnd().endsWith("  return asmFunc(info, options);\n}")).toBe(true)
  expect(patched).toContain("HEAPF32 = new Float32Array(nextBuffer, 0, byteLength >>> 2);")
  expect(patched).toContain("HEAPF64 = new Float64Array(nextBuffer, 0, byteLength >>> 3);")
  expect(patched).toContain("new Uint8Array(nextBuffer, 0, buffer.byteLength).set(HEAPU8);")
  expect(assertAllExplicitBufferViews(patched)).toBe(EXPECTED_BUFFER_VIEWS)
})

test("patchNetworkBuffer fails closed on missing, duplicated, or invalid anchors", () => {
  const base = makeBinaryenFixture()
  const invalidCases: ReadonlyArray<readonly [string, string]> = [
    [
      "missing instantiate",
      base.replace("function instantiate(info) {", "function create(info) {"),
    ],
    ["duplicated instantiate", `${base}\n// function instantiate(info) {`],
    ["missing asmFunc", base.replace("function asmFunc(imports) {", "function inner(imports) {")],
    ["duplicated asmFunc", `${base}\n// function asmFunc(imports) {`],
    ["missing return tail", base.replace("  return asmFunc(info);\n}", "  return null;\n}")],
    [
      "duplicated return tail",
      base.replace(
        "  return asmFunc(info);\n}",
        "  return asmFunc(info);\n}\n  return asmFunc(info);\n}",
      ),
    ],
    [
      "missing buffer/HEAP block",
      base.replace(
        " var HEAPF64 = new Float64Array(buffer);",
        " var HEAPX = new Float64Array(buffer);",
      ),
    ],
    [
      "duplicated buffer/HEAP block",
      base.replace(
        " var HEAPF64 = new Float64Array(buffer);",
        [
          " var HEAPF64 = new Float64Array(buffer);",
          ` var buffer = new ArrayBuffer(${INITIAL_WASM_BYTES});`,
          " var HEAP8 = new Int8Array(buffer);",
          " var HEAP16 = new Int16Array(buffer);",
          " var HEAP32 = new Int32Array(buffer);",
          " var HEAPU8 = new Uint8Array(buffer);",
          " var HEAPU16 = new Uint16Array(buffer);",
          " var HEAPU32 = new Uint32Array(buffer);",
          " var HEAPF32 = new Float32Array(buffer);",
          " var HEAPF64 = new Float64Array(buffer);",
        ].join("\n"),
      ),
    ],
    [
      "missing __wasm_memory_grow",
      base.replace(
        "function __wasm_memory_grow(pagesToAdd) {",
        "function __wasm_grow(pagesToAdd) {",
      ),
    ],
    [
      "duplicated __wasm_memory_grow",
      base.replace(
        " return {\n",
        ` function __wasm_memory_size() {\n  return buffer.byteLength >> 16;\n }\n \n function __wasm_memory_grow(pagesToAdd) {\n  pagesToAdd = pagesToAdd | 0;\n  var oldPages = __wasm_memory_size() | 0;\n  var newPages = oldPages + pagesToAdd | 0;\n  if ((oldPages < newPages) && (newPages < 65536)) {\n   var newBuffer = new ArrayBuffer(newPages << 16);\n   var newHEAP8 = new Int8Array(newBuffer);\n   newHEAP8.set(HEAP8);\n   HEAP8 = new Int8Array(newBuffer);\n   HEAP16 = new Int16Array(newBuffer);\n   HEAP32 = new Int32Array(newBuffer);\n   HEAPU8 = new Uint8Array(newBuffer);\n   HEAPU16 = new Uint16Array(newBuffer);\n   HEAPU32 = new Uint32Array(newBuffer);\n   HEAPF32 = new Float32Array(newBuffer);\n   HEAPF64 = new Float64Array(newBuffer);\n   buffer = newBuffer;\n   bufferView = HEAPU8;\n  }\n  return oldPages;\n }\n return {\n`,
      ),
    ],
    [
      "single duplicated __wasm_memory_grow before export",
      base.replace(
        " return {\n",
        ` function __wasm_memory_grow(pagesToAdd) {\n  return buffer.byteLength >> 16;\n }\n return {\n`,
      ),
    ],
    [
      "single duplicated __wasm_memory_size before export",
      base.replace(
        " return {\n",
        ` function __wasm_memory_size() {\n  return buffer.byteLength >> 16;\n }\n return {\n`,
      ),
    ],
    ["missing bufferView decl", base.replace("  var bufferView;\n", "")],
    [
      "duplicated bufferView decl",
      base.replace("  var bufferView;\n", "  var bufferView;\n  var bufferView;\n"),
    ],
    ["missing bufferView copy", base.replace("bufferView.copyWithin(", "HEAPU8.copyWithin(")],
    ["missing bufferView fill", base.replace("bufferView.fill(", "HEAPU8.fill(")],
    ["missing bufferView binding", base.replace("\n bufferView = HEAPU8;\n", "\n")],
    ["missing memory getter", base.replace("return buffer;", "return HEAPU8.buffer;")],
    [
      "unexpected HEAP* declaration",
      base.replace(
        " bufferView = HEAPU8;",
        " var HEAP64 = new BigInt64Array(buffer);\n bufferView = HEAPU8;",
      ),
    ],
    [
      "comma-separated HEAP* declarator",
      base.replace(
        " bufferView = HEAPU8;",
        " var cached = 0, HEAP_ALIAS = HEAPU8;\n bufferView = HEAPU8;",
      ),
    ],
    ["non-page-multiple initial bytes", makeBinaryenFixture(INITIAL_WASM_BYTES + 1)],
    ["zero initial bytes", makeBinaryenFixture(0)],
    ["over-envelope initial bytes", makeBinaryenFixture((ENVELOPE_PAGES + 1) * WASM_PAGE_BYTES)],
  ]
  for (const [label, broken] of invalidCases) {
    expect(() => patchNetworkBuffer(broken), label).toThrow()
  }
})

test("built network.buffer.js preserves Binaryen header and explicit 3-arg views", async () => {
  const source = await Bun.file(BUFFER_URL).text()
  expect(source).toContain("Copyright 2015 WebAssembly Community Group participants")
  expect(source).toContain("Binaryen 132.0.0")
  expect(source).toContain("Apache-2.0; see LICENSES/Apache-2.0.txt")
  expect(source).toContain("HEAPF32 = new Float32Array(nextBuffer, 0, byteLength >>> 2);")
  expect(source).toContain("HEAPF64 = new Float64Array(nextBuffer, 0, byteLength >>> 3);")
  expect(assertAllExplicitBufferViews(source)).toBe(EXPECTED_BUFFER_VIEWS)
})

test("idle network.buffer.js stays fixed-length at 21 pages after tcp_buffer()", () => {
  const exports = instantiate(HOST_IMPORTS)
  try {
    callExport(exports, "tcp_buffer")
    expect(exports.memory.buffer.resizable).toBe(false)
    expect(exports.memory.buffer.byteLength).toBe(METADATA_PAGES * WASM_PAGE_BYTES)
  } finally {
    callExport(exports, "tcp_dispose")
  }
})

test("memory.grow enforces exact Wasm semantics, lazy promotion, zero-fill, and 1 GiB cap", () => {
  const exports = instantiate(HOST_IMPORTS)
  try {
    const pointer = callExport(exports, "tcp_buffer")
    const idleBuffer = exports.memory.buffer
    expect(idleBuffer.resizable).toBe(false)
    expect(idleBuffer.byteLength).toBe(METADATA_PAGES * WASM_PAGE_BYTES)

    // grow(0), grow(-1), and grow(16385) never promote or mutate memory.
    expect(exports.memory.grow(0)).toBe(METADATA_PAGES)
    expect(exports.memory.buffer).toBe(idleBuffer)
    expect(exports.memory.buffer.resizable).toBe(false)
    expect(exports.memory.grow(-1)).toBe(-1)
    expect(exports.memory.grow(ENVELOPE_PAGES + 1)).toBe(-1)
    expect(exports.memory.buffer).toBe(idleBuffer)
    expect(exports.memory.buffer.byteLength).toBe(METADATA_PAGES * WASM_PAGE_BYTES)

    // Seed sentinel bytes before promoting past 4 MiB.
    const sentinel = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x42, 0x99])
    new Uint8Array(exports.memory.buffer, pointer, sentinel.length).set(sentinel)

    // First slab growth (>= 4 MiB) promotes once to 1 GiB maxByteLength and zero-fills new pages.
    expect(exports.memory.grow(SLAB_PAGES)).toBe(METADATA_PAGES)
    const promoted = exports.memory.buffer
    const slab1Pages = METADATA_PAGES + SLAB_PAGES
    expect(promoted).not.toBe(idleBuffer)
    expect(promoted.resizable).toBe(true)
    expect(promoted.maxByteLength).toBe(ENVELOPE_BYTES)
    expect(promoted.byteLength).toBe(slab1Pages * WASM_PAGE_BYTES)
    expect(Array.from(new Uint8Array(promoted, pointer, sentinel.length))).toEqual(
      Array.from(sentinel),
    )
    const slab1NewBytes = new Uint8Array(
      promoted,
      METADATA_PAGES * WASM_PAGE_BYTES,
      SLAB_PAGES * WASM_PAGE_BYTES,
    )
    expect(slab1NewBytes.every((byte) => byte === 0)).toBe(true)

    // Second growth resizes the same ArrayBuffer in place.
    expect(exports.memory.grow(SLAB_PAGES)).toBe(slab1Pages)
    const slab2Pages = slab1Pages + SLAB_PAGES
    expect(exports.memory.buffer).toBe(promoted)
    expect(exports.memory.buffer.byteLength).toBe(slab2Pages * WASM_PAGE_BYTES)
    expect(Array.from(new Uint8Array(promoted, pointer, sentinel.length))).toEqual(
      Array.from(sentinel),
    )
    expect(
      new Uint8Array(promoted, slab1Pages * WASM_PAGE_BYTES, WASM_PAGE_BYTES).every(
        (byte) => byte === 0,
      ),
    ).toBe(true)

    // Exact 16,384-page envelope succeeds; +1 returns -1 without mutating buffer or data.
    expect(exports.memory.grow(ENVELOPE_PAGES - slab2Pages)).toBe(slab2Pages)
    expect(exports.memory.buffer).toBe(promoted)
    expect(exports.memory.buffer.byteLength).toBe(ENVELOPE_BYTES)
    expect(
      new Uint8Array(promoted, (ENVELOPE_PAGES - 1) * WASM_PAGE_BYTES, WASM_PAGE_BYTES).every(
        (byte) => byte === 0,
      ),
    ).toBe(true)
    expect(exports.memory.grow(1)).toBe(-1)
    expect(exports.memory.buffer).toBe(promoted)
    expect(exports.memory.buffer.byteLength).toBe(ENVELOPE_BYTES)
    expect(Array.from(new Uint8Array(promoted, pointer, sentinel.length))).toEqual(
      Array.from(sentinel),
    )
  } finally {
    callExport(exports, "tcp_dispose")
  }
})

test("explicit { resizable: false } keeps fixed-length buffers across growth", () => {
  const exports = instantiate(HOST_IMPORTS, { resizable: false })
  try {
    const pointer = callExport(exports, "tcp_buffer")
    const sentinel = new Uint8Array([0x12, 0x34, 0x56, 0x78])
    new Uint8Array(exports.memory.buffer, pointer, sentinel.length).set(sentinel)
    expect(exports.memory.grow(SLAB_PAGES)).toBe(METADATA_PAGES)
    expect(exports.memory.buffer.resizable).toBe(false)
    expect(exports.memory.buffer.byteLength).toBe((METADATA_PAGES + SLAB_PAGES) * WASM_PAGE_BYTES)
    expect(Array.from(new Uint8Array(exports.memory.buffer, pointer, sentinel.length))).toEqual(
      Array.from(sentinel),
    )
    expect(exports.memory.grow(ENVELOPE_PAGES)).toBe(-1)
  } finally {
    callExport(exports, "tcp_dispose")
  }
})

test("bounded 512 MiB and custom budgets make zero maxByteLength attempts and do not contaminate unbounded runtimes", () => {
  const script = `
    import assert from "node:assert/strict";
    import { mock } from "bun:test";
    const { instantiate: original } = await import(${JSON.stringify(BUFFER_URL)});
    const captured = [];
    await mock.module(${JSON.stringify(BUFFER_URL)}, () => ({
      instantiate(imports, options) {
        const instance = original(imports, options);
        captured.push({ options, memory: instance.memory });
        return instance;
      },
    }));
    const { bytes, createRuntime, declareSharedMemoryPlatform } = await import(${JSON.stringify(ROOT_URL)});
    const { NetNamespace } = await import(${JSON.stringify(HELPER_URL)});
    const { NetHost } = await import(${JSON.stringify(HOST_URL)});
    const { createRing } = await import(${JSON.stringify(RING_URL)});
    const originalCreateNamespace = NetNamespace.create;
    const namespaces = [];
    NetNamespace.create = async function (...args) {
      const ns = await originalCreateNamespace.apply(this, args);
      namespaces.push(ns);
      return ns;
    };
    const Native = ArrayBuffer;
    let maxByteLengthAttempts = 0;
    let resizeCalls = 0;
    class Observed extends Native {
      constructor(length = 0, options) {
        if (options?.maxByteLength !== undefined) maxByteLengthAttempts++;
        super(length, options);
      }
      resize(newLength) {
        resizeCalls++;
        super.resize(newLength);
      }
    }
    globalThis.ArrayBuffer = Observed;
    const counts = { fixedBuffer: true, sharedMemory: true, privateMemory: false };
    const SLAB_FILL_BYTES = 1 << 20;
    const SLAB_FILL_CONNECTIONS = 5;

    async function waitReady(read) {
      for (let round = 0; round < 300; round++) {
        const value = read();
        if (value !== -2) return value;
        await Bun.sleep(1);
      }
      throw new Error("Timed out waiting for loopback socket operation");
    }

    function driveQueuedNamespaceTraffic(ns, port, entry, beforeAttempts) {
      const accepted = [];
      const bound = ns.listen(port, {
        owner: {},
        handle: port,
        local: { address: "127.0.0.1", family: "IPv4", port },
        accept(_peer, _local, socket) {
          accepted.push(socket);
        },
      });
      assert.equal(bound, port);
      assert.equal(ns.commitListener(ns.address(port)), true);
      const sink = () => ({ data() {}, end() {} });
      let afterSlab1;
      for (let index = 0; index < SLAB_FILL_CONNECTIONS; index++) {
        const conn = ns.connect(port, sink());
        assert.notEqual(typeof conn, "number");
        const payload = new Uint8Array(SLAB_FILL_BYTES).fill(0x20 + index);
        assert.equal(conn.socket.write(payload), SLAB_FILL_BYTES);
        if (index === 0) {
          afterSlab1 = {
            resizable: entry.memory.buffer.resizable,
            bytes: entry.memory.buffer.byteLength,
            maxByteLength: entry.memory.buffer.maxByteLength,
            attempts: maxByteLengthAttempts - beforeAttempts,
            buffer: entry.memory.buffer,
          };
        }
      }
      assert.equal(accepted.length, SLAB_FILL_CONNECTIONS);
      for (let index = 0; index < SLAB_FILL_CONNECTIONS; index++) {
        const expectedByte = 0x20 + index;
        let received = 0;
        accepted[index].receive({
          data(chunk) {
            for (let i = 0; i < chunk.length; i++) {
              assert.equal(chunk[i], expectedByte);
            }
            received += chunk.length;
          },
          end() {},
        });
        assert.equal(received, SLAB_FILL_BYTES);
      }
      return afterSlab1;
    }

    async function verifyHelperRoundTrip(network, port) {
      const serverRing = createRing();
      const clientRing = createRing();
      const forbid = async () => { throw Error("external fetch"); };
      const serverHelper = network.createHelper({ ring: serverRing, fetch: forbid });
      const clientHelper = network.createHelper({ ring: clientRing, fetch: forbid });
      const serverHost = new NetHost(serverRing, (req) => serverHelper.handle(req), undefined, { shared: true });
      const clientHost = new NetHost(clientRing, (req) => clientHelper.handle(req), undefined, { shared: true });
      try {
        const listener = serverHost.listen("127.0.0.1", port);
        const client = clientHost.connect("localhost", port);
        const server = await waitReady(() => serverHost.accept(listener));
        assert.ok(server > 0);
        assert.equal(clientHost.write(client, new Uint8Array([4, 5, 6])), 3);
        const read = await waitReady(() => serverHost.read(server, 3));
        assert.deepEqual(Array.from(read), [4, 5, 6]);
      } finally {
        clientHost.dispose();
        serverHost.dispose();
        clientHelper.dispose();
        serverHelper.dispose();
      }
    }

    async function runProfile(sharedMemory, port) {
      const runtime = createRuntime({
        sharedMemory,
        workers: { fs: new URL(${JSON.stringify(FS_WORKER_URL)}) },
        filesystem: { storage: "memory" },
      });
      const beforeAttempts = maxByteLengthAttempts;
      const beforeResizes = resizeCalls;
      try {
        const reservedBeforeNetwork = runtime.sharedMemory.snapshot().reservedBytes;
        const network = await runtime.network();
        const reservedAfterNetwork = runtime.sharedMemory.snapshot().reservedBytes;
        const entry = captured[captured.length - 1];
        const ns = namespaces[namespaces.length - 1];
        const idleResizable = entry.memory.buffer.resizable;
        const idleBytes = entry.memory.buffer.byteLength;
        const idleAttempts = maxByteLengthAttempts - beforeAttempts;
        const reservedBeforeFirstWrite = runtime.sharedMemory.snapshot().reservedBytes;
        const afterSlab1 = driveQueuedNamespaceTraffic(ns, port, entry, beforeAttempts);
        const trafficDeltaBytes =
          runtime.sharedMemory.snapshot().reservedBytes - reservedBeforeFirstWrite;
        await verifyHelperRoundTrip(network, port + 100);
        return {
          idleResizable,
          idleBytes,
          idleAttempts,
          slab1Resizable: afterSlab1.resizable,
          slab1Attempts: afterSlab1.attempts,
          slab1MaxByteLength: afterSlab1.maxByteLength,
          sameBufferOnSlab2: entry.memory.buffer === afterSlab1.buffer,
          finalResizable: entry.memory.buffer.resizable,
          finalBytes: entry.memory.buffer.byteLength,
          attempts: maxByteLengthAttempts - beforeAttempts,
          resizes: resizeCalls - beforeResizes,
          networkActivationDeltaBytes: reservedAfterNetwork - reservedBeforeNetwork,
          trafficDeltaBytes,
        };
      } finally {
        await runtime.dispose();
      }
    }

    try {
      const iphone = await runProfile(
        declareSharedMemoryPlatform({ kind: "bounded", budgetBytes: bytes(${IPHONE_BUDGET_BYTES}), counts }),
        33101,
      );
      const unbounded = await runProfile(
        declareSharedMemoryPlatform({ kind: "unbounded" }),
        33102,
      );
      const custom = await runProfile(
        declareSharedMemoryPlatform({ kind: "bounded", budgetBytes: bytes(${CUSTOM_BUDGET_BYTES}), counts }),
        33103,
      );
      console.log(JSON.stringify({ iphone, unbounded, custom }));
    } finally {
      NetNamespace.create = originalCreateNamespace;
      globalThis.ArrayBuffer = Native;
    }
  `
  const result = runIsolated(script) as {
    iphone: Record<string, unknown>
    unbounded: Record<string, unknown>
    custom: Record<string, unknown>
  }
  for (const bounded of [result.iphone, result.custom]) {
    expect(bounded.idleResizable).toBe(false)
    expect(bounded.idleBytes).toBe(METADATA_PAGES * WASM_PAGE_BYTES)
    expect(bounded.idleAttempts).toBe(0)
    expect(bounded.slab1Resizable).toBe(false)
    expect(bounded.finalResizable).toBe(false)
    expect(bounded.attempts).toBe(0)
    expect(bounded.resizes).toBe(0)
    expect(bounded.networkActivationDeltaBytes).toBe(0)
    expect(bounded.trafficDeltaBytes).toBe(0)
    expect(Number(bounded.finalBytes)).toBeGreaterThanOrEqual(
      (METADATA_PAGES + 2 * SLAB_PAGES) * WASM_PAGE_BYTES,
    )
  }
  expect(result.unbounded.idleResizable).toBe(false)
  expect(result.unbounded.idleBytes).toBe(METADATA_PAGES * WASM_PAGE_BYTES)
  expect(result.unbounded.idleAttempts).toBe(0)
  expect(result.unbounded.slab1Resizable).toBe(true)
  expect(result.unbounded.slab1Attempts).toBe(1)
  expect(result.unbounded.slab1MaxByteLength).toBe(ENVELOPE_BYTES)
  expect(result.unbounded.sameBufferOnSlab2).toBe(true)
  expect(result.unbounded.finalResizable).toBe(true)
  expect(result.unbounded.attempts).toBe(1)
  expect(Number(result.unbounded.resizes)).toBeGreaterThanOrEqual(1)
})

test("missing ArrayBuffer.prototype.resize stays on fixed copy growth", () => {
  const script = `
    import assert from "node:assert/strict";
    import { mock } from "bun:test";
    const { instantiate: original } = await import(${JSON.stringify(BUFFER_URL)});
    let memory;
    await mock.module(${JSON.stringify(BUFFER_URL)}, () => ({
      instantiate(imports, options) {
        const instance = original(imports, options);
        memory = instance.memory;
        return instance;
      },
    }));
    const { NetNamespace } = await import(${JSON.stringify(HELPER_URL)});
    const Native = ArrayBuffer;
    let maxByteLengthAttempts = 0;
    class LegacyArrayBuffer extends Native {
      constructor(length = 0, options) {
        if (options?.maxByteLength !== undefined) maxByteLengthAttempts++;
        super(length, options);
      }
    }
    LegacyArrayBuffer.prototype.resize = undefined;
    globalThis.ArrayBuffer = LegacyArrayBuffer;
    const ns = await NetNamespace.create();
    const accepted = [];
    try {
      assert.equal(ns.listen(33201, {
        owner: {},
        handle: 1,
        local: { address: "127.0.0.1", family: "IPv4", port: 33201 },
        accept(_peer, _local, socket) { accepted.push(socket); },
      }), 33201);
      assert.ok(ns.commitListener(ns.address(33201)));
      const sink = () => ({ data() {}, end() {} });
      for (let index = 0; index < 5; index++) {
        const conn = ns.connect(33201, sink());
        assert.notEqual(typeof conn, "number");
        const payload = new Uint8Array(1 << 20).fill(index + 1);
        assert.equal(conn.socket.write(payload), payload.length);
      }
      let received = 0;
      accepted[4].receive({
        data(chunk) {
          assert.ok(chunk.every((byte) => byte === 5));
          received += chunk.length;
        },
        end() {},
      });
      assert.equal(received, 1 << 20);
      assert.equal(ns.failed(), undefined);
      console.log(JSON.stringify({
        maxByteLengthAttempts,
        resizable: memory.buffer.resizable,
        byteLength: memory.buffer.byteLength,
      }));
    } finally {
      ns.dispose();
      globalThis.ArrayBuffer = Native;
    }
  `
  const result = runIsolated(script)
  expect(result.maxByteLengthAttempts).toBe(0)
  expect(result.resizable).toBe(false)
  expect(Number(result.byteLength)).toBeGreaterThanOrEqual(
    (METADATA_PAGES + 2 * SLAB_PAGES) * WASM_PAGE_BYTES,
  )
})

for (const throwKind of ["range-error", "primitive-oom"] as const) {
  test(`promotion failure (${throwKind}) falls back to exact-size fixed slabs and keeps namespace live`, () => {
    const throwStatement =
      throwKind === "range-error"
        ? 'throw new RangeError("simulated resizable reservation failure");'
        : 'throw "out of memory";'
    const script = `
      import assert from "node:assert/strict";
      import { mock } from "bun:test";
      const { instantiate: original } = await import(${JSON.stringify(BUFFER_URL)});
      let memory;
      await mock.module(${JSON.stringify(BUFFER_URL)}, () => ({
        instantiate(imports, options) {
          const instance = original(imports, options);
          memory = instance.memory;
          return instance;
        },
      }));
      const { NetNamespace } = await import(${JSON.stringify(HELPER_URL)});
      const Native = ArrayBuffer;
      let maxByteLengthAttempts = 0;
      let fixedSlabAllocations = 0;
      class RefusingPromotion extends Native {
        constructor(length = 0, options) {
          if (options?.maxByteLength !== undefined) {
            maxByteLengthAttempts++;
            ${throwStatement}
          }
          if (length >= 4 * 1024 * 1024) fixedSlabAllocations++;
          super(length, options);
        }
      }
      globalThis.ArrayBuffer = RefusingPromotion;
      const ns = await NetNamespace.create();
      const accepted = [];
      try {
        assert.equal(ns.listen(33301, {
          owner: {},
          handle: 1,
          local: { address: "127.0.0.1", family: "IPv4", port: 33301 },
          accept(_peer, _local, socket) { accepted.push(socket); },
        }), 33301);
        assert.ok(ns.commitListener(ns.address(33301)));
        const sink = () => ({ data() {}, end() {} });
        const counts = [0, 0, 0, 0, 0];
        for (let index = 0; index < 5; index++) {
          const conn = ns.connect(33301, sink());
          assert.notEqual(typeof conn, "number");
          const payload = new Uint8Array(1 << 20).fill(index + 11);
          assert.equal(conn.socket.write(payload), payload.length);
        }
        // Verify byte-for-byte integrity across both slab 1 (index 0..3) and slab 2 (index 4).
        for (let index = 0; index < 5; index++) {
          const expected = index + 11;
          accepted[index].receive({
            data(chunk) {
              assert.ok(chunk.every((byte) => byte === expected));
              counts[index] += chunk.length;
            },
            end() {},
          });
          assert.equal(counts[index], 1 << 20);
        }
        // Verify the namespace remains live after both slabs.
        const probe = ns.connect(33301, sink());
        assert.notEqual(typeof probe, "number");
        let probeReceived = "";
        accepted[5].receive({
          data(chunk) { probeReceived += new TextDecoder().decode(chunk); },
          end() {},
        });
        assert.equal(probe.socket.write(new TextEncoder().encode("still-live")), 10);
        assert.equal(probeReceived, "still-live");
        assert.equal(ns.failed(), undefined);
        console.log(JSON.stringify({
          maxByteLengthAttempts,
          fixedSlabAllocations,
          resizable: memory.buffer.resizable,
          byteLength: memory.buffer.byteLength,
        }));
      } finally {
        ns.dispose();
        globalThis.ArrayBuffer = Native;
      }
    `
    const result = runIsolated(script)
    expect(result.maxByteLengthAttempts).toBe(1)
    expect(Number(result.fixedSlabAllocations)).toBeGreaterThanOrEqual(2)
    expect(result.resizable).toBe(false)
    expect(Number(result.byteLength)).toBeGreaterThanOrEqual(
      (METADATA_PAGES + 2 * SLAB_PAGES) * WASM_PAGE_BYTES,
    )
  })
}
