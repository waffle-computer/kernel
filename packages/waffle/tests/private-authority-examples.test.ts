import { expect, test } from "bun:test"
import { resolve } from "node:path"
import { Int32Array as UnlistedView } from "./fixtures/unlisted-intrinsics.ts"
import {
  enforcedModules,
  scanAuthorityProject,
  type AuthorityFinding,
} from "../tooling/private-authority.ts"
import { AUTHORITY_SCAN_HANG_CAP_MS } from "./helpers/authority-scan-cap.ts"

const ROOT = resolve(import.meta.dir, "..")
const EXAMPLES = "tests/fixtures/private-authority-examples.ts"
const AUTHORITY_GLOBAL = "authority-global"

const REJECTED = [
  "liveAtomics",
  "liveConstructor",
  "liveGetter",
  "liveSubview",
  "privateMap",
  "inferredMap",
  "liveIteration",
  "privateArrayBinding",
  "privateParameterBinding",
  "liveSpread",
  "liveArrayMethod",
  "liveArrayFrom",
  "liveReflection",
  "liveApply",
  "liveCall",
  "liveBind",
  "liveProxy",
  "species",
  "iterator",
  "aliasedBuiltin",
  "aliasedConstructor",
  "privateFunctionReceiver",
  "renamedCaptureGetter",
  "livePrototypeCall",
  "inheritedDescriptor",
  "inheritedOptions",
  "inheritedPropertyMap",
  "inheritedProxyHandler",
  "liveIdentity",
  "liveGlobalMessage",
  "liveSelfMessage",
  "liveTypedPortMessage",
  "liveWorkerConstructor",
  "liveQualifiedWorkerConstructor",
  "aliasedWorkerGlobal",
  "destructuredWorkerGlobal",
  "livePortCall",
  "livePortApply",
  "liveReflectWorker",
  "liveReflectApply",
  "liveQualifiedSelfMessage",
  "liveAnnotatedPortAlias",
  "liveAssertedPortAlias",
  "liveRepeatedGlobalQualifier",
  "liveQualifiedReflectApply",
  "liveCapturedFunctionBind",
  "typeAliasDoesNotShadow",
  "liveEntrySort",
]
const ACCEPTED = [
  "captured",
  "indexed",
  "ordinaryPayload",
  "ordinaryArrayBinding",
  "runtimeMethod",
  "plainObjectSpread",
  "harmlessText",
  "ordinaryNamedCall",
  "renamedCaptured",
  "ownedTransportMessage",
  "destructuredOwnedTransport",
  "reassignedTransportAlias",
  "reassignedPortAlias",
  "localFunctionParameterBind",
]
/** Each of these sends once through a local name, which is right, and once through the global. */
const ONE_LIVE_SEND = [
  "liveMessageAfterCatch",
  "liveMessageAfterFor",
  "liveMessageAfterForIn",
  "liveMessageAfterForOf",
  "liveMessageAfterSwitch",
  "liveMessageAfterLabel",
  "liveMessageOutsideParameter",
  "liveAfterNamedFunction",
  "liveMessageInsideClass",
]

const isIn = (finding: AuthorityFinding, scope: string) =>
  finding.scope === scope || finding.scope.startsWith(`${scope}.`)

test(
  "the guard rejects each unsafe example and accepts each safe one",
  async () => {
    const findings = await scanAuthorityProject(ROOT, [EXAMPLES])
    expect(findings.filter((finding) => finding.file !== EXAMPLES)).toEqual([])
    const rejected = new Set(findings.map((finding) => finding.scope))
    expect(REJECTED.filter((name) => !rejected.has(name))).toEqual([])
    expect(ACCEPTED.filter((name) => rejected.has(name))).toEqual([])
    for (const name of ONE_LIVE_SEND) {
      const sends = findings.filter((f) => f.rule === AUTHORITY_GLOBAL && isIn(f, name))
      expect(
        sends.map((finding) => finding.expression),
        name,
      ).toEqual(["postMessage(0)"])
    }
    const afterClass = findings.filter((finding) => isIn(finding, "liveAfterNamedClass"))
    expect(afterClass.map((finding) => finding.expression)).toEqual(['new Worker("./worker.js")'])
    const rules = new Set<string>(findings.map((finding) => finding.rule))
    for (const rule of [
      "mutable-getter",
      "private-iteration",
      "species",
      "native-conversion",
      AUTHORITY_GLOBAL,
    ])
      expect(rules, rule).toContain(rule)
    expect(enforcedModules).toContain("proc/intrinsics.ts")
  },
  AUTHORITY_SCAN_HANG_CAP_MS,
)

/** Scans the project with text added to some of its files. */
async function scanWith(
  added: Readonly<Record<string, string>>,
  auditDependencies = false,
): Promise<AuthorityFinding[]> {
  const changed = new Map<string, string>()
  for (const [file, text] of Object.entries(added)) {
    const path = resolve(ROOT, file)
    changed.set(path, `${await Bun.file(path).text()}\n${text}\n`)
  }
  return scanAuthorityProject(ROOT, [], auditDependencies, (path) => changed.get(path))
}

const GUEST_ENTRY = "browser/audio/guest.ts"
/** Gets the transport checks alone. */
const MEMORY_VIEWS = "core/memory-views.ts"
const LOADS_VIEWS = 'import "../../core/memory-views.ts";'

test(
  "loop variables and qualified globals mean what they are bound to",
  async () => {
    const probe = `
function ownedAfterLoop(callbacks: readonly ((value: number) => void)[]) {
  for (var postMessage of callbacks) postMessage(1);
  postMessage?.(2);
}
function ownedQualifiedSender(globalThis: { self: { postMessage(value: number): void } }) {
  globalThis.self.postMessage(0);
}`
    expect(await scanWith({ [GUEST_ENTRY]: LOADS_VIEWS, [MEMORY_VIEWS]: probe })).toEqual([])
  },
  AUTHORITY_SCAN_HANG_CAP_MS,
)

test(
  "the view of a guest's memory gets the transport checks alone",
  async () => {
    const send = "globalThis.postMessage(908)"
    const added = { [GUEST_ENTRY]: `${LOADS_VIEWS}\n${send};`, [MEMORY_VIEWS]: `${send};` }
    const findings = await scanWith(added)
    expect(findings).toHaveLength(2)
    for (const file of [GUEST_ENTRY, MEMORY_VIEWS])
      expect(findings).toContainEqual(expect.objectContaining({ file, expression: send }))
    const audit = await scanWith(added, true)
    expect(audit.filter((finding) => finding.file === MEMORY_VIEWS)).toEqual([
      expect.objectContaining({ expression: send }),
    ])
  },
  AUTHORITY_SCAN_HANG_CAP_MS,
)

test(
  "the guard follows an import that loads code, and no import of types",
  async () => {
    const SOURCE = "browser/worker/source.ts"
    const types = [
      'import type { WorkerSource as DefaultSource } from "../worker/source.js";',
      'import { type WorkerSource as InlineSource } from "../worker/source.js";',
      'export type { WorkerSource } from "../worker/source.js";',
      'export { type WorkerSource as InlineExport } from "../worker/source.js";',
    ].join("\n")
    expect(await scanWith({ [GUEST_ENTRY]: types })).toEqual([])
    expect(await scanWith({ [GUEST_ENTRY]: "void import(`../worker/source.js`);" })).toContainEqual(
      expect.objectContaining({ file: SOURCE, rule: AUTHORITY_GLOBAL }),
    )
  },
  AUTHORITY_SCAN_HANG_CAP_MS,
)

function unlistedConstructor(buffer: SharedArrayBuffer): Int32Array {
  return new UnlistedView(buffer)
}

test(
  "a module with a similar name is neither a capture nor trusted",
  async () => {
    expect(unlistedConstructor(new SharedArrayBuffer(4))).toBeInstanceOf(Int32Array)
    const unlisted = "tests/fixtures/unlisted-intrinsics.ts"
    const findings = await scanAuthorityProject(ROOT, [
      unlisted,
      "tests/private-authority-examples.test.ts",
    ])
    expect(findings).toContainEqual(
      expect.objectContaining({ file: unlisted, scope: "unlistedGetter" }),
    )
    expect(findings).toContainEqual(
      expect.objectContaining({ scope: "unlistedConstructor", rule: "mutable-builtin" }),
    )
  },
  AUTHORITY_SCAN_HANG_CAP_MS,
)
