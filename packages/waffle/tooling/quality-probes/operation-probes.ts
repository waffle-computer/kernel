// Operation sets: each kind of set, then the map sections that declare them.
import { readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { ownersMustFail, ownersOptions, realMap } from "./harness.ts"
import { importProbes } from "./import-table-probes.ts"
import { messageProbes } from "./message-probes.ts"
import { opcodeProbes } from "./opcode-probes.ts"
import { PROBE_CHANGE, seededMap, type ProbeWorkspace } from "./workspace.ts"

export async function operationProbes(workspace: ProbeWorkspace): Promise<void> {
  const { directory, ownersMap, transportSeed } = workspace
  await opcodeProbes(workspace)
  await messageProbes(workspace)
  await importProbes(workspace)
  await rm(transportSeed, { recursive: true })
  const added = await seededMap(workspace, {
    "Operation violations": `| \`ProbeOp.PROBE has no production sender\` | \`${PROBE_CHANGE}\` |`,
  })
  await ownersMustFail(
    "an operation violation recorded in the same change",
    ownersOptions(added, realMap),
    "operation violations may only shrink; added: ProbeOp.PROBE has no production sender",
  )
  const lines = (await readFile(realMap, "utf8")).split("\n")
  const setsStart = lines.indexOf("## Operation sets")
  const knownStart = lines.indexOf("## Known violations")
  const violationsStart = lines.indexOf("## Operation violations")
  const stripped = lines
    .slice(0, setsStart)
    .concat(lines.slice(knownStart, violationsStart))
    .join("\n")
  await writeFile(ownersMap, stripped)
  await ownersMustFail(
    "operation sections removed from the current map",
    ownersOptions(ownersMap, ownersMap),
    'missing section "## Operation sets"',
  )
  const preAdoptionMap = join(directory, "pre-adoption-owners.md")
  await writeFile(preAdoptionMap, stripped)
  const withoutProcesses = lines
    .filter((line) => !line.startsWith("| `runtime_proc` imports "))
    .join("\n")
  await writeFile(ownersMap, withoutProcesses)
  await ownersMustFail(
    "a required operation set removed against a pre-adoption base",
    ownersOptions(ownersMap, preAdoptionMap),
    'operation set "runtime_proc imports" (runtime_proc) was removed',
  )
  const misspelled = lines
    .map((line) => line.replace("host-abi.md` `runtime_proc`", "host-abi.md` `runtime_process`"))
    .join("\n")
  await writeFile(ownersMap, misspelled)
  await ownersMustFail(
    "a misspelled operation declaration symbol",
    ownersOptions(ownersMap, realMap),
    "does not index import module runtime_process",
  )
}
