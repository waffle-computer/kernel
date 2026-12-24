/** A page of the new kernel that gets the copies of `dash` and `bash` for `fork` in the way that a case wants. */
import { join } from "node:path"
import { FORK_SCRIPTS } from "../../../../../lab/programs/fork-scripts.ts"
import { TWO_WAYS } from "../packed.ts"
import { type BootOptions, type Ended, KernelPage } from "../runner/kernel-page.ts"
import { Engine } from "../runner/names.ts"
import type { TestRun } from "../runner/test-run.ts"

export const Program = { Dash: "dash", Bash: "bash" } as const
export type Program = (typeof Program)[keyof typeof Program]
/** Which files the page gets of a program. The number of a function means that it is only in the second file. */
export const Files = { Whole: "whole", Usual: "usual" } as const
export const Copies = { Usual: "usual", Rest: "rest" } as const
export type Copies = (typeof Copies)[keyof typeof Copies]
/** What becomes of a request for a file of copies. */
export type Answer = (file: Response) => Response | Promise<Response>
export const give: Answer = (file) => file

/** What a page asks for: a program, or one of its files of copies. */
const FILE = /^\/programs\/(dash|bash|two-ways)(\.fork|\.fork-rest)?\.wasm$/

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
  file = (...path: readonly string[]): Response => new Response(Bun.file(join(this.files, ...path)))
  private respond(path: string): Response | Promise<Response> | undefined {
    if (path === `/${TWO_WAYS}.wasm`) return this.file(`${TWO_WAYS}.wasm`)
    const [, program, kind] = FILE.exec(path) ?? []
    if (!program) return undefined
    const what = this.serving.get(program) ?? Files.Usual
    const isWhole = what === Files.Whole
    if (!kind) return isWhole ? this.file(what, `${program}.wasm`) : this.file(`${program}.wasm`)
    if (isWhole) return this.file(what, `${program}.fork.wasm`)
    const which = kind === ".fork" ? Copies.Usual : Copies.Rest
    this.asked[which]++
    if (program === TWO_WAYS) return this.answers[which](this.file(`${TWO_WAYS}${kind}.wasm`))
    const ending = which === Copies.Rest ? ".rest.wasm" : ".wasm"
    return this.answers[which](this.file(program, what + ending))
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
