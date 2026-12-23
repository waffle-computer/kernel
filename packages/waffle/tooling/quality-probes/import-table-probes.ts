// Host import tables checked against their documented index.
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { CheckOwnersOptions } from "../owners/check.ts"
import { mustFail, mustPass, ownersCheck, ownersMustFail, ownersMustPass } from "./harness.ts"
import { minimalManifest, minimalProbeMap, seeded } from "./transport-fixtures.ts"
import type { ProbeWorkspace } from "./workspace.ts"

/** Each table is a file of its own, checked with a map that has only its row. */
export async function importProbes(workspace: ProbeWorkspace): Promise<void> {
  const { transportSeed } = workspace
  await writeFile(
    join(transportSeed, "abi.md"),
    "- `probe_mod`: `a`, `b`\n- Not built yet in `probe_mod`: `later`\n",
  )
  const table = '{ "probe_mod.a": () => 0, "probe_mod.b": () => 0 }'
  const emptyManifest = await minimalManifest(workspace, {})
  const inProcessImport = async (
    fileName: string,
    content: string,
  ): Promise<CheckOwnersOptions> => {
    await writeFile(join(transportSeed, fileName), content)
    const map = await minimalProbeMap(
      workspace,
      `| Probe imports | \`${seeded(workspace)}/abi.md\` \`probe_mod\` | \`${seeded(workspace)}/\` | \`${seeded(workspace)}/${fileName}\` \`probeImports\` |`,
    )
    return { mapPath: map, baseMapPath: map, manifestPath: emptyManifest }
  }

  await ownersMustPass(
    "one import table that matches its index",
    await inProcessImport(
      "imports-1.ts",
      `export const probeImports: Record<string, () => number> = ${table};\n`,
    ),
  )
  await ownersMustFail(
    "an import key deleted after the table literal",
    await inProcessImport(
      "imports-2.ts",
      `export const probeImports: Record<string, () => number> = ${table};\ndelete probeImports["probe_mod.b"];\n`,
    ),
    "probe_mod.b is declared",
  )
  await ownersMustFail(
    "an undocumented import key assigned through a local alias",
    await inProcessImport(
      "imports-3.ts",
      `export const probeImports: Record<string, () => number> = ${table};\nconst alias = probeImports;\nalias["probe_mod.c"] = () => 0;\n`,
    ),
    "handles probe_mod.c, which",
  )
  await ownersMustFail(
    "an undocumented import key added with Object.assign",
    await inProcessImport(
      "imports-4.ts",
      `export const probeImports: Record<string, () => number> = ${table};\nObject.assign(probeImports, { "probe_mod.c": () => 0 });\n`,
    ),
    "handles probe_mod.c, which",
  )
  await ownersMustFail(
    "a second conditional import table in the same file",
    await inProcessImport(
      "imports-5.ts",
      `export function bind(flag: boolean) {\n  const probeImports = flag ? ${table} : ${table};\n  return probeImports;\n}\n`,
    ),
    "probe_mod.a is handled at",
  )

  await ownersMustFail(
    "an import that is both answered and listed as not built yet",
    await inProcessImport(
      "imports-6.ts",
      `export const probeImports: Record<string, () => number> = ${table.replace(" }", ', "probe_mod.later": () => 0 }')};\n`,
    ),
    "still lists as not built yet",
  )

  const cliMap = await minimalProbeMap(
    workspace,
    `| Probe imports | \`${seeded(workspace)}/abi.md\` \`probe_mod\` | \`${seeded(workspace)}/\` | \`${seeded(workspace)}/imports.ts\`, \`${seeded(workspace)}/table.ts\` \`probeImports\`, \`table\` |`,
  )
  const cliArgs = ownersCheck(cliMap).concat(["--manifest", emptyManifest])
  const imports = join(transportSeed, "imports.ts")
  const tableFile = join(transportSeed, "table.ts")
  await writeFile(tableFile, `export const table: Record<string, () => number> = ${table};\n`)
  await writeFile(imports, 'export { table as probeImports } from "./table.ts";\n')
  await mustPass("an import table re-exported from a helper module", cliArgs)
  await writeFile(
    tableFile,
    'export const table: Record<string, () => number> = { "probe_mod.a": () => 0 };\n',
  )
  await mustFail(
    "a changed table imported by an unchanged handler",
    cliArgs,
    "probe_mod.b is declared",
  )
}
