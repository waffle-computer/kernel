/** The joined prototype, behind the interface that every measured system has. */
import { CaseId } from "../../home/scoreboard/board/lib/cases.ts"
import { inputFiles } from "../../home/scoreboard/board/page/adapters/inputs.ts"
import { type GuestAdapter, runOne } from "../../home/scoreboard/board/page/suite.ts"
import { PYTHON_PATH, pythonModules } from "../../programs/python.ts"
import type { Spread } from "../host.ts"
import { System } from "../page.ts"

const DIR = "/work"

export function createAdapter(query: URLSearchParams): GuestAdapter {
  const saved = query.get("fs") === "opfs"
  const workers = Number(query.get("workers") ?? 1)
  const spread = (query.get("spread") ?? "none") as Spread
  const python = (query.get("cases") ?? "").split(",").includes(CaseId.PYTHON)
  const meta: Record<string, unknown> = { storage: saved ? "OPFS" : "memory", shell: "dash", workers, spread }
  let system: System
  const sh = (script: string): Promise<{ out: string; err: string }> => system.call("sh", [script])
  const guest: GuestAdapter = {
    meta,
    async boot() {
      system = await System.boot({ volume: saved ? "board" : undefined, workers, warm: workers, host: { spread } })
      const { out, err } = await sh("echo READY")
      if (out !== "READY\n") throw new Error(`dash printed ${JSON.stringify(out)} ${err}`)
    },
    async prepare(note = () => {}) {
      note("input files")
      for (const { rel, bytes } of await inputFiles()) await system.call("put", [`${DIR}/${rel}`, bytes])
      if (python) {
        note("python library")
        const archive = await (await fetch("/waffle/python-stdlib.tgz")).arrayBuffer()
        for (const [path, bytes] of await pythonModules(new Uint8Array(archive))) await system.call("put", [path, bytes])
      }
      note("first commands")
      await sh("sha256sum /dev/null; :")
      note("input check")
      meta.check = (await runOne(guest, CaseId.CHECK)).result
    },
    async start(caseId, id, onText) {
      let text = ""
      const { status, err } = await system.call<{ status: number; err: string }>("stream", [[`${DIR}/b.sh`, caseId, String(id)], DIR, { PYTHONPATH: PYTHON_PATH }], (more) => onText((text += more)))
      Object.assign(meta, { counters: await system.call("counters", []), disk: system.diskNumbers() })
      if (status !== 0) throw new Error(`dash ended ${status}: ${err}`)
    },
    async dispose() {
      await system.stop()
    },
  }
  return guest
}
