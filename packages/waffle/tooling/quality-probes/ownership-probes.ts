// The owners check: retired imports and their exemptions, caller rules, advisories and known
// violations, all seeded at production paths.
import { mkdir, rm, writeFile } from "node:fs/promises"
import { basename, join } from "node:path"
import {
  mustFail,
  ownersCheck,
  ownersMustFail,
  ownersMustPass,
  ownersOptions,
  root,
} from "./harness.ts"
import { PROBE_CHANGE, seededMap, seededOwnershipMap, type ProbeWorkspace } from "./workspace.ts"

/** A module only the kernel may import, and a type it exports. */
const OWNED = "kernel/calls/more-imports.ts"
const OWNED_TYPE = "MoreImport"
const OWNED_FROM_SEED = "../../kernel/calls/more-imports.js"

async function retiredImportProbes(workspace: ProbeWorkspace, baseMap: string): Promise<void> {
  const { kernelSeed, nestedSeed, transportSeed } = workspace
  const seed = `vfs/worker/${basename(kernelSeed)}`
  // Seeded entries that no other module loads, retired only in this seeded map.
  const directory = basename(transportSeed)
  const names = `vfs/${directory}/names.ts`
  const whole = `vfs/${directory}/whole.ts`
  await writeFile(
    join(root, names),
    "export interface RetiredOptions {}\nexport const RETIRED_WORDS = 1;\nexport const retiredByteLength = 4;\n",
  )
  await writeFile(join(root, whole), "export const retired = 1;\n")
  const retiredRows = {
    "Retired imports": [
      `| \`${names}\` | \`RetiredOptions\`, \`RETIRED_WORDS\` | \`${PROBE_CHANGE}\` |`,
      `| \`${whole}\` | | \`${PROBE_CHANGE}\` |`,
    ].join("\n"),
  }
  const retiredFull = await seededMap(workspace, retiredRows)
  // Each spelling resolves to the entry with retired names. Keep the first probe on the full CLI map.
  await writeFile(
    kernelSeed,
    `import type { RetiredOptions } from ".././/${directory}/./names.js";\nexport type Probe = RetiredOptions;\n`,
  )
  await mustFail(
    "retired name through another path spelling",
    ownersCheck(retiredFull),
    `${seed}:1 loads RetiredOptions from ${names}`,
  )
  const retired = await seededOwnershipMap(workspace, retiredRows)
  await writeFile(kernelSeed, `export const probe = () => import("../${directory}/names.js");\n`)
  await ownersMustFail(
    "retired module through a literal dynamic import",
    ownersOptions(retired),
    `${seed}:1 loads RetiredOptions from ${names}`,
  )
  await writeFile(
    kernelSeed,
    `export const probe = () => import("../${directory}/whol\\u0065.js");\n`,
  )
  await ownersMustFail(
    "retired module through an escaped dynamic import literal",
    ownersOptions(retired),
    `${seed}:1 loads ${whole}`,
  )
  await writeFile(
    kernelSeed,
    `export type Probe = typeof import("../${directory}/names.js").RETIRED_WORDS;\n`,
  )
  await ownersMustFail(
    "retired name through an inline import type",
    ownersOptions(retired),
    `${seed}:1 loads RETIRED_WORDS from ${names}`,
  )
  await rm(kernelSeed)
  await mkdir(nestedSeed)
  await writeFile(
    join(nestedSeed, "runtime.ts"),
    `export * from "../../${whole.replace(/\.ts$/, ".js")}";\n`,
  )
  await ownersMustFail(
    "retired module re-exported from a nested runtime.ts",
    ownersOptions(retired),
    `browser/${basename(nestedSeed)}/runtime.ts:1 loads ${whole}`,
  )
  await rm(nestedSeed, { recursive: true })
  // An exemption covers one importer and the names it lists, and nothing else.
  const exempted = await seededOwnershipMap(workspace, {
    "Retired imports": `| \`${names}\` | \`RETIRED_WORDS\`, \`retiredByteLength\` | \`${PROBE_CHANGE}\` |`,
    "Retired import exemptions": `| \`${seed}\` | \`${names}\` | \`RETIRED_WORDS\` |`,
  })
  await writeFile(
    kernelSeed,
    `import { RETIRED_WORDS } from "../${directory}/names.js";\nexport const words = RETIRED_WORDS;\n`,
  )
  await ownersMustPass("an existing exemption for one retired name", ownersOptions(exempted))
  await writeFile(
    kernelSeed,
    `import { RETIRED_WORDS, retiredByteLength } from "../${directory}/names.js";\nexport const words = RETIRED_WORDS;\nexport const probe = retiredByteLength;\n`,
  )
  await ownersMustFail(
    "another retired name from the same importer",
    ownersOptions(exempted),
    `${seed}:1 loads retiredByteLength from ${names}`,
  )
  await writeFile(
    kernelSeed,
    `import { RETIRED_WORDS } from "../${directory}/names.js";\nexport const words = RETIRED_WORDS;\n`,
  )
  await ownersMustFail(
    "an exemption added in the same change as its import",
    ownersOptions(exempted, baseMap),
    `retired import exemptions may only shrink; added: ${seed} imports RETIRED_WORDS from ${names}`,
  )
  await rm(kernelSeed)
  const stale = await seededOwnershipMap(workspace, {
    "Retired import exemptions": `| \`core/rights.ts\` | \`${whole}\` | |`,
  })
  await ownersMustFail(
    "stale retired-import exemption",
    ownersOptions(stale),
    `exemption matches no retired load; remove it: core/rights.ts imports ${whole}`,
  )
}

export async function ownershipProbes(workspace: ProbeWorkspace): Promise<void> {
  const { directory, kernelSeed, transportSeed } = workspace
  const baseMap = await seededOwnershipMap(workspace, {}, join(directory, "owners-base.md"))
  try {
    await retiredImportProbes(workspace, baseMap)
    const seed = `vfs/worker/${basename(kernelSeed)}`
    await writeFile(kernelSeed, `export type { ${OWNED_TYPE} } from "${OWNED_FROM_SEED}";\n`)
    await ownersMustFail(
      "import from a caller the owners map does not allow",
      ownersOptions(baseMap),
      `${seed}:1 imports ${OWNED}`,
    )
    const recorded = await seededOwnershipMap(workspace, {
      "Known violations": `| \`${seed} imports ${OWNED}\` | \`${PROBE_CHANGE}\` |`,
    })
    await ownersMustPass("a violation the comparison base already records", ownersOptions(recorded))
    await ownersMustFail(
      "a violation recorded in the same change that adds it",
      ownersOptions(recorded, baseMap),
      `known violations may only shrink; added: ${seed} imports ${OWNED}`,
    )
    await writeFile(kernelSeed, `export type Probe = import("${OWNED_FROM_SEED}").${OWNED_TYPE};\n`)
    await ownersMustFail(
      "owner import through an inline import type",
      ownersOptions(baseMap),
      `${seed}:1 imports ${OWNED}`,
    )
    await writeFile(kernelSeed, "export class QualityProbeProcessTable {}\n")
    const marked = await seededOwnershipMap(workspace, {
      Owners: `| Probe | \`${OWNED}\` | | \`/ProcessTable$/\` | |`,
    })
    await ownersMustPass(
      "a state name outside its owner is advisory",
      ownersOptions(marked),
      `advisory: ${seed}:1 declares QualityProbeProcessTable`,
    )
    await rm(kernelSeed)
    const missing = await seededOwnershipMap(workspace, {
      Owners: "| Probe | `proc/quality-probe-missing.ts` | | | |",
    })
    await ownersMustFail(
      "owners map row naming a missing module",
      ownersOptions(missing),
      "proc/quality-probe-missing.ts does not exist",
    )
    const fixed = await seededOwnershipMap(workspace, {
      "Known violations": `| \`core/rights.ts imports ${OWNED}\` | \`${PROBE_CHANGE}\` |`,
    })
    await ownersMustFail(
      "known violation that no longer occurs",
      ownersOptions(fixed),
      `known violation no longer occurs; remove its row: core/rights.ts imports ${OWNED}`,
    )
  } finally {
    await rm(transportSeed, { recursive: true, force: true })
  }
}
