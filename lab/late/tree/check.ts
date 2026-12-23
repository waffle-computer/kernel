/**
 * The large tree under Bun, on a copy of the volume that `make.ts` made. LAB_DISK=1 lets the disk forget everything again
 * and again, LAB_DISK=calm only what it must. LAB_ROWS and LAB_PAGES are the sizes of the tables.
 * Usage: LAB_VOLUME=… LAB_DISK=calm LAB_ROWS=4096 bun check.ts [WORD]
 */
import { auditFiles } from "../../combined/audit.ts"
import { bootWith } from "../../combined/check.ts"
import { sh } from "../../combined/driver.ts"
import { LATE_GUESTS } from "../places.ts"
import { nearDisk } from "../near-disk.ts"
import { releasedPrograms } from "../../combined/check.ts"
import { PROGRAMS } from "../../combined/places.ts"
import { runStep, type Shell, someContents, STEPS } from "./cases.ts"
import { planOf } from "./plan.ts"

const [word = "", files] = process.argv.slice(2)
const plan = await planOf(files === undefined ? undefined : Number(files))
const rows = (await releasedPrograms()).concat({ id: "late", path: "/usr/bin/late", aliases: [] })
const host = await bootWith(rows, (id) => `${id === "late" ? LATE_GUESTS : PROGRAMS}/${id}.wasm`, undefined, { diagnostic: (text) => console.error(text) })
const shell: Shell = { sh: (script) => sh(host, script) }
let bad = 0
for (const step of STEPS.filter(({ name }) => name.includes(word))) {
  const { name, ms, wrong, second } = await runStep(shell, plan, step)
  bad += wrong.length
  console.log(wrong.length > 0 ? "BAD" : "ok", name, `${ms.toFixed(0)} ms`, JSON.stringify(second), wrong.join("\n  "))
}
for (const [path, contents] of someContents(plan, 200)) {
  const { out } = await shell.sh(`cat '${path}'`)
  if (out === contents || word !== "") continue
  bad++
  console.log("BAD contents of", path)
}
const audit = auditFiles(host.kernel, host.files)
console.log(bad + audit.length === 0 ? "all right" : `${bad} wrong`, audit.slice(0, 5).join("\n"), `forgot ${nearDisk?.forgot} times, ${nearDisk?.disk.names.evicted} directories left, ${nearDisk?.disk.names.brought} came`)
process.exit(bad + audit.length === 0 ? 0 : 1)
