/** This prototype, started as a page would ship it, behind the interface that every measured system of the scoreboard has. */
import { CaseId } from "../../home/scoreboard/board/lib/cases.ts"
import { inputFiles } from "../../home/scoreboard/board/page/adapters/inputs.ts"
import { type GuestAdapter, runOne } from "../../home/scoreboard/board/page/suite.ts"
import { PYTHON_PATH, pythonModules } from "../../programs/python.ts"
import { Runtime } from "../runtime.ts"
// Made by the server that serves this page.
import packed from "packed-programs"

const DIR = "/work"
/** `python` finds its modules, and everything else is as if the script had been started by itself. */
const WITH_PYTHON = `export PYTHONPATH=${PYTHON_PATH}; . "$0"`

export function createAdapter(query: URLSearchParams): GuestAdapter {
  const saved = query.get("fs") === "opfs"
  const python = (query.get("cases") ?? "").split(",").includes(CaseId.PYTHON)
  const pages = Number(query.get("pages") ?? 0) || undefined
  const meta: Record<string, unknown> = { storage: saved ? "OPFS" : "memory", shell: "dash", pages }
  let runtime: Runtime
  const guest: GuestAdapter = {
    meta,
    async boot() {
      runtime = new Runtime({ programs: packed, base: "/start/", volume: saved ? "board" : undefined, pages })
      const { out, err } = await runtime.sh(["-c", "echo READY"])
      if (out !== "READY\n") throw new Error(`dash printed ${JSON.stringify(out)} ${err}`)
    },
    async prepare(note = () => {}) {
      note("input files")
      await runtime.put((await inputFiles()).map(({ rel, bytes }) => ({ path: `${DIR}/${rel}`, bytes })))
      if (python) {
        note("python library")
        const archive = await (await fetch("/waffle/python-stdlib.tgz")).arrayBuffer()
        await runtime.put((await pythonModules(new Uint8Array(archive))).map(([path, bytes]) => ({ path, bytes })))
      }
      note("input check")
      meta.check = (await runOne(guest, CaseId.CHECK)).result
    },
    async start(caseId, id, onText) {
      const { status, err } = await runtime.sh(["-c", WITH_PYTHON, `${DIR}/b.sh`, caseId, String(id)], DIR, onText)
      if (status !== 0) throw new Error(`dash ended ${status}: ${err}`)
    },
    dispose: () => runtime.stop(),
  }
  return guest
}
