import { WebContainer } from "@webcontainer/api"
import { CaseId } from "../../lib/cases.ts"
import { type CaseRun, type GuestAdapter, NotAvailable } from "../suite.ts"
import { inputFiles } from "./inputs.ts"

interface Exec {
  readonly code: number
  readonly out: string
  readonly ms: number
}

const WALK = `const fs=require('fs');const w=d=>fs.readdirSync(d,{withFileTypes:true}).reduce((n,e)=>n+(e.isDirectory()?w(d+'/'+e.name):1),0);`
const TREE_SHA = `const c=require('crypto'),f2=require('fs');const h=d=>{const x=c.createHash('sha256');for(const a of f2.readdirSync(d).sort())for(const b of f2.readdirSync(d+'/'+a).sort())x.update(f2.readFileSync(d+'/'+a+'/'+b));return x.digest('hex')};`

/** WebContainers has no POSIX sh. Cases run through its own `jsh` or Node, and are labelled so. */
export function createAdapter(): GuestAdapter {
  const meta: Record<string, unknown> = { storage: "in memory", shell: "jsh; no POSIX sh, cases use jsh or Node" }
  let wc: WebContainer
  const run = async (cmd: string, args: string[]): Promise<Exec> => {
    const started = performance.now()
    const proc = await wc.spawn(cmd, args)
    let out = ""
    const drained = proc.output.pipeTo(new WritableStream({ write: (chunk) => void (out += chunk) }))
    const code = await proc.exit
    const ms = performance.now() - started
    await drained.catch(() => {})
    return { code, out: out.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").trim(), ms }
  }
  const must = async (cmd: string, args: string[]): Promise<Exec> => {
    const r = await run(cmd, args)
    if (r.code !== 0) throw new Error(`${cmd} ${args.join(" ")} ended ${r.code}: ${r.out.slice(-200)}`)
    return r
  }
  /** jsh has no loops, so one shell runs the command 20 times in a row. The time includes that shell's start. */
  const repeat = async (n: number, command: string): Promise<CaseRun> => {
    const r = await must("jsh", ["-c", Array.from({ length: n }, () => command).join(" && ")])
    return { ms: r.ms, result: String(n) }
  }
  const timedNode = async (code: string, verify: (out: string) => string = (o) => o): Promise<CaseRun> => {
    const r = await must("node", ["-e", code])
    return { ms: r.ms, result: verify(r.out) }
  }
  const has = async (name: string): Promise<boolean> => (await run("jsh", ["-c", `which ${name}`])).code === 0
  const cases: Partial<Record<CaseId, () => Promise<CaseRun>>> = {
    [CaseId.CLEAR1]: async () => ({ ms: (await must("jsh", ["-c", "clear"])).ms, result: "1" }),
    [CaseId.CLEAR20]: () => repeat(20, "clear"),
    [CaseId.EXT20]: () => repeat(20, "cat /dev/null"),
    [CaseId.PIPE_MIN]: async () => {
      let ms = 0
      let out = ""
      for (let i = 0; i < 5; i++) {
        const r = await run("jsh", ["-c", "echo hello | cat | cat | cat"])
        if (r.code !== 0) throw new NotAvailable(`jsh pipeline ended ${r.code}: ${r.out.slice(0, 120)}`)
        ms += r.ms
        // There is no wc here, so the last stage is a third cat and its bytes are counted outside.
        out = r.out
      }
      return { ms, result: `${out.length + 1} 5` }
    },
    [CaseId.SHA]: () =>
      timedNode("console.log(require('crypto').createHash('sha256').update(require('fs').readFileSync('data4m')).digest('hex'))"),
    [CaseId.COPY]: async () => {
      await must("node", ["-e", "require('fs').rmSync('t',{recursive:true,force:true})"])
      const r = await must("cp", ["-r", "tree", "t"])
      const check = await must("node", ["-e", `${TREE_SHA}console.log(h('t'))`])
      return { ms: r.ms, result: check.out }
    },
    [CaseId.CREATE]: async () => {
      await must("node", ["-e", "require('fs').rmSync('c',{recursive:true,force:true})"])
      const r = await must("node", [
        "-e",
        "const fs=require('fs');const p=fs.readFileSync('tree/d00/f0.txt');fs.mkdirSync('c');for(let d=0;d<20;d++){const q='c/'+String(d).padStart(2,'0');fs.mkdirSync(q);for(let f=0;f<10;f++)fs.writeFileSync(q+'/'+f,p)}",
      ])
      const check = await must("node", ["-e", `${TREE_SHA}console.log(h('c'))`])
      return { ms: r.ms, result: check.out }
    },
    [CaseId.WALK]: () => timedNode(`${WALK}let n;for(let i=0;i<5;i++)n=w('tree');console.log(n)`),
    [CaseId.PYTHON]: async () => {
      if (!(await has("python3"))) throw new NotAvailable("python3 not installed")
      const r = await must("python3", ["bench.py"])
      return { ms: r.ms, result: r.out }
    },
    [CaseId.GREP]: async () => {
      if (!(await has("grep"))) throw new NotAvailable("grep not installed")
      const r = await must("grep", ["-Eor", "WAFFLE_NEEDLE_", "tree"])
      return { ms: r.ms, result: String(r.out.split("\n").length) }
    },
    [CaseId.SORT]: async () => {
      throw new NotAvailable((await has("sort")) ? "sort present but jsh cannot redirect it" : "sort not installed")
    },
    [CaseId.PIPE_DATA]: async () => {
      throw new NotAvailable((await has("seq")) ? "seq present, pipeline not attempted" : "seq not installed")
    },
    [CaseId.LOOP]: async () => {
      const r = await run("jsh", ["-c", "i=0; while [ $i -lt 5 ]; do i=$((i+1)); done; echo $i"])
      if (r.out !== "5") throw new NotAvailable(`jsh has no while loop: ${r.code} ${r.out.slice(0, 120)}`)
      const full = await must("jsh", ["-c", "i=0; while [ $i -lt 50000 ]; do i=$((i+1)); done; echo $i"])
      return { ms: full.ms, result: full.out }
    },
  }
  return {
    meta,
    async boot() {
      wc = await WebContainer.boot()
      const r = await run("jsh", ["-c", "echo READY"])
      if (!r.out.includes("READY")) throw new Error(`jsh echo failed: ${r.code} ${r.out}`)
    },
    async prepare() {
      const made = new Set<string>()
      for (const file of await inputFiles()) {
        const dir = file.rel.slice(0, Math.max(0, file.rel.lastIndexOf("/")))
        if (dir && !made.has(dir)) await wc.fs.mkdir(dir, { recursive: true })
        made.add(dir)
        await wc.fs.writeFile(file.rel, file.bytes)
      }
      meta.commands = (await run("ls", ["/bin", "/usr/bin", "/usr/local/bin"])).out.slice(0, 2000)
      meta.node = (await run("node", ["--version"])).out
    },
    async runCase(id) {
      const act = cases[id]
      if (act) return act()
      if (await has(id)) throw new NotAvailable(`${id} present but not driven`)
      throw new NotAvailable(`${id} not installed`)
    },
  }
}
