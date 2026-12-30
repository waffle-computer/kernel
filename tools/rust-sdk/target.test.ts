import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, relative, resolve } from "node:path"
import { test } from "node:test"
import { isDeepStrictEqual } from "node:util"
import {
  DEFAULT_WASI_TARGET,
  WASI_TARGETS,
  WASI_THREADS_TARGET,
  type WasiTarget,
} from "../wasi-libc-install.ts"
import { PROBE, TEST_CAP_MS } from "./caps.ts"
import { selection } from "./options.ts"
import { assertTargetSchema, RUST_NIGHTLY, writeWaffleTarget } from "./target.ts"

type Spec = Record<string, unknown>

function print(target: string, output: string): string {
  return execFileSync(
    "rustup",
    ["run", RUST_NIGHTLY, "rustc", "-Zunstable-options", "--target", target, "--print", output],
    { encoding: "utf8", ...PROBE },
  )
}

function assertAllowedDiff(base: Spec, spec: Spec, cTarget: WasiTarget, stem: string) {
  const removed = Object.keys(base).filter((key) => !Object.hasOwn(spec, key))
  assert.deepEqual(removed, ["pre-link-objects-fallback"])
  const changes = Object.entries(spec).filter(
    ([key, value]) => !isDeepStrictEqual(value, base[key]),
  )
  const threaded = cTarget === WASI_THREADS_TARGET
  const args = ["--stack-first", "--no-demangle"]
  if (threaded) {
    args.unshift("-z", "stack-size=1048576")
    args.push("--import-memory", "--export-memory", "--shared-memory", "--max-memory=33554432")
  }
  assert.deepEqual(Object.fromEntries(changes), {
    "crt-objects-fallback": "false",
    "crt-static-allows-dylibs": false,
    "disable-redzone": true,
    "dynamic-linking": false,
    "entry-name": "__main_argc_argv",
    env: "",
    features: threaded
      ? "+atomics,+bulk-memory,+mutable-globals,+exception-handling"
      : "+exception-handling",
    linker: "clang",
    "linker-flavor": "wasm-lld-cc",
    "main-needs-argc-argv": true,
    metadata: { description: stem, host_tools: false, std: false, tier: null },
    "no-default-libraries": false,
    "only-cdylib": false,
    os: "waffle",
    "pre-link-args": {
      "wasm-lld": args,
      "wasm-lld-cc": args.map((arg) => `-Wl,${arg}`).concat(`--target=${cTarget}`),
    },
    "target-family": ["unix", "wasm"],
  })
  assert.equal(spec["llvm-target"], cTarget)
  assert.deepEqual(spec["llvm-args"], ["-wasm-use-legacy-eh=false"])
  assert.equal(spec["is-like-wasm"], true)
  assert.equal(spec["tls-model"], "local-exec")
  assert.equal(spec.singlethread ?? false, !threaded)
}

function assertCfg(path: string, cTarget: WasiTarget) {
  const cfg = print(path, "cfg").trim().split("\n")
  const threaded = cTarget === WASI_THREADS_TARGET
  assert.equal(
    cfg.includes('target_feature="atomics"'),
    threaded,
    "atomics must match the memory profile",
  )
  assert.equal(
    cfg.includes("target_has_threads"),
    threaded,
    "thread support must match the memory profile",
  )
  const identity = cfg.filter((line) =>
    /^target_(os|arch|vendor|env|abi|endian|family|pointer_width|object_format)=/.test(line),
  )
  assert.deepEqual(identity.toSorted(), [
    'target_abi=""',
    'target_arch="wasm32"',
    'target_endian="little"',
    'target_env=""',
    'target_family="unix"',
    'target_family="wasm"',
    'target_object_format="wasm"',
    'target_os="waffle"',
    'target_pointer_width="32"',
    'target_vendor="unknown"',
  ])
  for (const required of [
    "unix",
    'panic="abort"',
    'relocation_model="static"',
    'target_feature="bulk-memory"',
    'target_feature="crt-static"',
    'target_feature="exception-handling"',
    'target_feature="mutable-globals"',
    'target_has_atomic="64"',
    "target_thread_local",
  ])
    assert.ok(cfg.includes(required), `missing ${required}`)
}

for (const cTarget of WASI_TARGETS) {
  test(
    `${cTarget} preserves the compiler ABI and exposes the Waffle Unix cfg`,
    { timeout: TEST_CAP_MS },
    async () => {
      const scratch = await mkdtemp(join(tmpdir(), "waffle-rust-target-"))
      try {
        const stem =
          cTarget === WASI_THREADS_TARGET
            ? "wasm32-unknown-waffle-threads"
            : "wasm32-unknown-waffle"
        const directory = join(scratch, "targets")
        const path = await writeWaffleTarget(relative(process.cwd(), directory), cTarget)
        assert.equal(path, resolve(directory, `${stem}.json`))
        const spec: Spec = JSON.parse(await readFile(path, "utf8"))
        const base: Spec = JSON.parse(print(cTarget, "target-spec-json"))
        assertAllowedDiff(base, spec, cTarget, stem)
        assertCfg(path, cTarget)
      } finally {
        await rm(scratch, { recursive: true, force: true })
      }
    },
  )
}

test(
  "rustc's schema rejects invalid CRT policy and unknown target fields",
  { timeout: TEST_CAP_MS },
  () => {
    const spec: Spec = JSON.parse(print(DEFAULT_WASI_TARGET, "target-spec-json"))
    assert.throws(
      () => assertTargetSchema({ ...spec, "crt-objects-fallback": false }),
      /crt-objects-fallback/,
    )
    assert.throws(
      () => assertTargetSchema({ ...spec, "unexpected-field": true }),
      /additional properties/,
    )
  },
)

test(
  "private cfg rejects a schema-valid target with atomics enabled",
  { timeout: TEST_CAP_MS },
  async () => {
    const scratch = await mkdtemp(join(tmpdir(), "waffle-rust-atomics-"))
    try {
      const path = await writeWaffleTarget(scratch, DEFAULT_WASI_TARGET)
      const spec: Spec = JSON.parse(await readFile(path, "utf8"))
      const withAtomics = { ...spec, features: "+atomics,+exception-handling" }
      assertTargetSchema(withAtomics)
      await writeFile(path, JSON.stringify(withAtomics))
      assert.throws(() => assertCfg(path, DEFAULT_WASI_TARGET), /atomics must match/)
    } finally {
      await rm(scratch, { recursive: true, force: true })
    }
  },
)

test("private limits and C++ selection stop at the SDK boundary", () => {
  const defaults = selection([])
  assert.deepEqual(defaults.privateMemory, { maxBytes: 268435456, stackBytes: 1048576 })
  assert.equal(defaults.cpp, false)
  const forwarded = ["--release", "--", "--cpp", "--max-memory", "bad"]
  const args = ["--max-memory=1073741824", "--cpp", "--stack-size", "8388608"].concat(forwarded)
  const selected = selection(args)
  assert.deepEqual(selected.privateMemory, { maxBytes: 1073741824, stackBytes: 8388608 })
  assert.equal(selected.cpp, true)
  assert.deepEqual(selected.build, forwarded)
  assert.deepEqual(selected.common, [])
  const boundary = selection(["--max-memory", "4294967296", "--stack-size=1048592"])
  assert.deepEqual(boundary.privateMemory, { maxBytes: 4294967296, stackBytes: 1048592 })
  assert.equal(selection(["--target=wasm32-unknown-waffle-threads"]).privateMemory, undefined)
})

test("private link settings reject ambiguous, unaligned and impossible requests", () => {
  for (const flag of ["--max-memory", "--stack-size"]) {
    for (const value of ["", "0", "-65536", "1.5", "0x1000000", "1e6", "4295032832", "123"])
      assert.throws(() => selection([`${flag}=${value}`]), new RegExp(flag))
    assert.throws(() => selection([flag]), /Missing value/)
    assert.throws(() => selection([flag, "4194304", `${flag}=4194304`]), /only once/)
    assert.throws(() => selection([flag, "4194304", `${flag}=8388608`]), /only once/)
    assert.throws(
      () => selection([flag, "4194304", "--target", "wasm32-unknown-waffle-threads"]),
      /private target/,
    )
  }
  assert.throws(() => selection(["--max-memory=2097168"]), /65536/)
  assert.throws(() => selection(["--max-memory=1048576"]), /leave room/)
  assert.throws(() => selection(["--stack-size=536870912"]), /leave room/)
  for (const flags of [["--cpp", "--cpp"], ["--cpp=true"], ["--cpp="]])
    assert.throws(() => selection(flags), /--cpp/)
})
