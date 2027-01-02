/** A page of the new kernel that gets the copies of `bash` for `fork` in the way that a case wants. */
import { join } from "node:path"
import { FORK_SCRIPTS } from "../../../../../lab/programs/fork-scripts.ts"
import { programCopySuffixes } from "../../../../../tools/program-pack.ts"
import type { ProgramRow } from "../../../kernel/late/start-names.ts"
import { MANIFEST } from "../hosts/programs.ts"
import { TWO_WAYS, TWO_WAYS_THREADS } from "../packed.ts"
import { type BootOptions, type Ended, KernelPage } from "../runner/kernel-page.ts"
import { Engine } from "../runner/names.ts"
import { programFile } from "../runner/programs.ts"
import type { TestRun } from "../runner/test-run.ts"
import { listenIn, toldIn } from "./told.ts"

export const Program = { Dash: "dash", Bash: "bash" } as const
export type Program = (typeof Program)[keyof typeof Program]
/**
 * Which files the page gets of a program. The number of a function means that it is only in the second file. `Other` is
 * another build, and `Older` had another list of functions.
 */
export const Files = { Whole: "whole", Usual: "usual", Other: "other", Older: "older" } as const
/** What a page asks for when a program forks: its two files of copies, and the tool that makes them in the page. */
export const Needed = { Usual: "usual", Rest: "rest", Tool: "tool" } as const
export type Needed = (typeof Needed)[keyof typeof Needed]
/** What becomes of a request for one of them. */
export type Answer = (file: Response) => Response | Promise<Response>
export const give: Answer = (file) => file

const FILE = /^\/programs\/([\w-]+)(\.fork|\.fork-rest)?\.wasm$/
const LIST = `/programs/${MANIFEST}`
const TOOL = "/wafflify.wasm"
const TOOL_FILE = join(import.meta.dir, "../../../interrupt/wafflify.wasm")
const WAYS = [TWO_WAYS, TWO_WAYS_THREADS]
/** The programs that have files of copies here. */
const PACKED: readonly string[] = [Program.Bash as string].concat(WAYS)

/** Firefox gives old pages back late, and has room for the compiled programs of about 80. */
const PAGES_BEFORE_COLLECTING = 10
/** What doesn't depend on the time or on a process number. */
const plain = ({ out, err, status }: Ended): string =>
  JSON.stringify([out, err.replaceAll(/\d+\.\d+s|\b\d{2,}\b/g, "#"), status])

interface BeginOptions extends BootOptions {
  readonly isLate?: boolean
  /** Whether the list of programs says where the files of copies are. */
  readonly isNamed?: boolean
}
export class ForkPage {
  page!: KernelPage
  answers: Record<Needed, Answer> = allGiven()
  /** How often, without those for `Files.Whole`. */
  asked: Record<Needed, number> = noneAsked()
  private isNamed = true
  private readonly serving = new Map<string, string>()
  private expected: Promise<readonly string[]> | undefined
  private pages = 0
  private constructor(
    private readonly run: TestRun,
    private readonly files: string,
  ) {}
  static async open(run: TestRun, files: string): Promise<ForkPage> {
    const opened = new ForkPage(run, files)
    opened.page = await KernelPage.open(run, { respond: (path) => opened.respond(path) })
    return opened
  }
  /** A program or one of its files of copies. */
  file = (program: string, what: string, kind = ""): Response =>
    new Response(Bun.file(join(this.files, program, what, `${program}${kind}.wasm`)))
  private respond(path: string): Response | Promise<Response> | undefined {
    if (path === LIST) return this.list()
    if (path === TOOL) return this.answer(Needed.Tool, new Response(Bun.file(TOOL_FILE)))
    const [, program = "", kind] = FILE.exec(path) ?? []
    if (!PACKED.includes(program)) return undefined
    const what = this.whatOf(program)
    const file = this.file(program, what, kind)
    if (!kind || what === Files.Whole) return file
    return this.answer(kind === ".fork" ? Needed.Usual : Needed.Rest, file)
  }
  private answer(which: Needed, file: Response): Response | Promise<Response> {
    this.asked[which]++
    return this.answers[which](file)
  }
  private readonly whatOf = (program: string): string => this.serving.get(program) ?? Files.Usual
  /** The system's programs and those two, which are not among them. */
  private async list(): Promise<Response> {
    const { programs } = (await Bun.file(await programFile(this.run.plan, MANIFEST)).json()) as {
      programs: readonly ProgramRow[]
    }
    const ways = WAYS.map((id): ProgramRow => ({ id, path: `/usr/bin/${id}`, aliases: [] }))
    const all = programs.concat(ways).map((row) => ({ ...row, copies: this.copiesOf(row) }))
    return Response.json({ programs: all })
  }
  /** A program that no case is about keeps its own files, so that the page makes no copies for it. */
  private copiesOf({ id: program, copies }: ProgramRow): readonly string[] | undefined {
    if (!PACKED.includes(program)) return copies
    if (!this.isNamed) return undefined
    const files = this.whatOf(program) === Files.Whole ? 1 : 2
    return programCopySuffixes.slice(0, files).map((suffix) => `${program}${suffix}`)
  }
  /** A new page that gets these files of `bash`. The other programs have their usual ones. */
  async begin(
    files: Partial<Record<typeof Program.Bash, string>>,
    { isLate = false, isNamed = true, ...options }: BeginOptions = {},
  ): Promise<void> {
    this.serving.clear()
    for (const [program, what] of Object.entries(files)) this.serving.set(program, what)
    this.isNamed = isNamed
    this.answers = allGiven()
    this.asked = noneAsked()
    const { tab } = this.page
    await tab.reload()
    const isFull = ++this.pages % PAGES_BEFORE_COLLECTING === 0
    if (isFull && this.run.plan.engine === Engine.Firefox) await tab.page.requestGC()
    await listenIn(tab)
    await this.page.boot({ ...options, host: { ...options.host, foresees: !isLate } })
  }
  sh = (script: string, program: Program = Program.Dash): Promise<Ended> =>
    this.page.sh(script, { argv: [`/usr/bin/${program}`, "-c", script] })
  /** What the page's owner heard about each file that was no good: its name, the reason and the status. */
  async told(): Promise<readonly string[]> {
    const all = await toldIn(this.page.tab)
    return all.map(({ name, url, reason, status }) =>
      url ? `${new URL(url).pathname.split("/").at(-1)} ${reason} ${status}` : name,
    )
  }

  /** What ordinary commands print in this shell. */
  async outputs(program: Program): Promise<readonly string[]> {
    const seen: string[] = []
    const scripts = FORK_SCRIPTS.filter(({ bash }) => !bash || program === Program.Bash)
    for (const { script } of scripts)
      seen.push(`${script}\t${plain(await this.sh(script, program))}`)
    return seen
  }
  /** The same in `bash` with all copies in one file. It leaves the page with that. */
  usually(): Promise<readonly string[]> {
    this.expected ??= this.begin({ [Program.Bash]: Files.Whole }).then(() =>
      this.outputs(Program.Bash),
    )
    return this.expected
  }
}
function allGiven(): Record<Needed, Answer> {
  return { usual: give, rest: give, tool: give }
}
function noneAsked(): Record<Needed, number> {
  return { usual: 0, rest: 0, tool: 0 }
}
