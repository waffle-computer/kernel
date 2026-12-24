/** A page of the new kernel that gets the copies of `dash` and `bash` for `fork` in the way that a case wants. */
import { join } from "node:path"
import { FORK_SCRIPTS } from "../../../../../lab/programs/fork-scripts.ts"
import { TWO_WAYS, TWO_WAYS_THREADS } from "../packed.ts"
import { type BootOptions, type Ended, KernelPage } from "../runner/kernel-page.ts"
import { Engine } from "../runner/names.ts"
import type { TestRun } from "../runner/test-run.ts"

export const Program = { Dash: "dash", Bash: "bash" } as const
export type Program = (typeof Program)[keyof typeof Program]
/**
 * Which files the page gets of a program. The number of a function means that it is only in the second file. `Other` is
 * another build, and `Older` had another list of functions.
 */
export const Files = { Whole: "whole", Usual: "usual", Other: "other", Older: "older" } as const
export const Copies = { Usual: "usual", Rest: "rest" } as const
export type Copies = (typeof Copies)[keyof typeof Copies]
/** What becomes of a request for a file of copies. */
export type Answer = (file: Response) => Response | Promise<Response>
export const give: Answer = (file) => file

/** What a page asks for: a program, or one of its files of copies. */
const FILE = /^\/programs\/(dash|bash|two-ways|two-ways-threads)(\.fork|\.fork-rest)?\.wasm$/
/** These are not installed, so the page asks for the programs elsewhere. */
const GUESTS: readonly string[] = [TWO_WAYS, TWO_WAYS_THREADS].map((name) => `/${name}.wasm`)

/** Firefox gives old pages back late, and has room for the compiled programs of about 80. */
const PAGES_BEFORE_COLLECTING = 10
/** What doesn't depend on the time or on a process number. */
const plain = ({ out, err, status }: Ended): string =>
  JSON.stringify([out, err.replaceAll(/\d+\.\d+s|\b\d{2,}\b/g, "#"), status])

export class ForkPage {
  page!: KernelPage
  answers: Record<Copies, Answer> = { usual: give, rest: give }
  /** How often, without those for `Files.Whole`. */
  asked: Record<Copies, number> = { usual: 0, rest: 0 }
  private readonly serving = new Map<string, string>()
  private readonly expected = new Map<Program, Promise<readonly string[]>>()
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
    const [, program, kind] = FILE.exec(GUESTS.includes(path) ? `/programs${path}` : path) ?? []
    if (!program) return undefined
    const what = this.serving.get(program) ?? Files.Usual
    const file = this.file(program, what, kind)
    if (!kind || what === Files.Whole) return file
    const which = kind === ".fork" ? Copies.Usual : Copies.Rest
    this.asked[which]++
    return this.answers[which](file)
  }
  /** A new page that gets these files. */
  async begin(
    files: Partial<Record<Program, string>>,
    { isLate = false, ...options }: BootOptions & { readonly isLate?: boolean } = {},
  ): Promise<void> {
    this.serving.clear()
    for (const [program, what] of Object.entries(files)) this.serving.set(program, what)
    this.answers = { usual: give, rest: give }
    this.asked = { usual: 0, rest: 0 }
    const { tab } = this.page
    await tab.reload()
    const isFull = ++this.pages % PAGES_BEFORE_COLLECTING === 0
    if (isFull && this.run.plan.engine === Engine.Firefox) await tab.page.requestGC()
    await this.page.boot({ ...options, host: { ...options.host, foresees: !isLate } })
  }
  sh = (script: string, program: Program = Program.Dash): Promise<Ended> =>
    this.page.sh(script, { argv: [`/usr/bin/${program}`, "-c", script] })

  /** What ordinary commands print in this shell. */
  async outputs(program: Program): Promise<readonly string[]> {
    const seen: string[] = []
    const scripts = FORK_SCRIPTS.filter(({ bash }) => !bash || program === Program.Bash)
    for (const { script } of scripts)
      seen.push(`${script}\t${plain(await this.sh(script, program))}`)
    return seen
  }
  /** The same with all copies in one file. It leaves the page with that. */
  usually(program: Program): Promise<readonly string[]> {
    const known = this.expected.get(program)
    if (known) return known
    const asked = this.begin({ [program]: Files.Whole }).then(() => this.outputs(program))
    this.expected.set(program, asked)
    return asked
  }
}
