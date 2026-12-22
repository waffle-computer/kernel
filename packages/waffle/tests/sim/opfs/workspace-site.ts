import { opfsExtentFileName } from "../../../vfs/diskfs/opfs-layout.ts"
import { BLOCK_SIZE } from "../../../vfs/types.ts"
import type { Actor, Program, World } from "../simulator.ts"
import { LARGE, TINY, type Content } from "./content.ts"
import { ExpectedWorkspaces, Presence, type ExpectedWorkspace } from "./expected-workspaces.ts"
import type * as ioProgram from "./io-program.ts"
import { done, type Outcome } from "./outcome.ts"
import { FailureCode, Site, type Crash, type SiteOptions } from "./site.ts"
import type * as workspacesPage from "./workspaces-page.ts"

/** What the site's workspaces have to be, whatever happened to its pages. */
export const WorkspaceCheck = {
  /** A workspace the page was told of stays until it is removed. */
  KEPT: "workspaces.kept",
  /** No listing shows a removed workspace, or one that nobody asked for. */
  ACCOUNTED: "workspaces.accounted-for",
  /** A file holds what its workspace promised to keep. */
  CONTENT: "workspaces.content",
  /** No directory of a workspace that is not there stays behind. */
  SWEPT: "workspaces.swept",
  /** Committed bytes that went missing are an error to whoever reads them, and stay removable. */
  LOSS: "workspaces.loss-is-reported",
} as const

export const LossWitness = {
  /** A read met the bytes that went missing. */
  NOTICED: "workspaces.loss-was-noticed",
} as const

/** What goes missing of a workspace, behind its back, once nobody has it open. */
export const Loss = {
  NOTHING: "nothing",
  EXTENT: "extent",
  /** The end of an extent. */
  TAIL: "tail",
} as const
export type Loss = (typeof Loss)[keyof typeof Loss]

/** What a page can be asked to do. */
export const Task = {
  CREATE: "create",
  WRITE: "write",
  READ: "read",
  REMOVE: "remove",
  DELETE_FILE: "delete-file",
  /** Leaves one tiny file, so that the workspace gives storage back. */
  TIDY: "tidy",
  LIST: "list",
} as const
export type Task = (typeof Task)[keyof typeof Task]

export interface Command {
  readonly task: Task
  /** Which of two pages does it. */
  readonly tab: number
  /** Which workspace and which file it is about, and what is written. */
  readonly pick: number
}

export interface Life {
  readonly commands: readonly Command[]
  readonly crash: Crash
}

const FILES = ["a", "b", "c"]
/** Around the inline limit, a block edge, and a few blocks. */
const SIZES = [1, 300, 5000, 20_000]
const TABS = 2
const TIDY_ROUNDS = 2

export interface Programs {
  readonly page: Program<typeof workspacesPage>
  readonly io: Program<typeof ioProgram>
}

type Page = Actor<typeof workspacesPage>

/** The pages of one app on one site, and what they were promised. */
export class WorkspaceSite {
  readonly site: Site
  private readonly expected = new ExpectedWorkspaces()
  private created = 0
  /** Volumes that nobody can see and no sweep removes, made after a clear by a page from before. */
  leftByClear: readonly string[] = []

  constructor(
    private readonly world: World,
    private readonly programs: Programs,
    options: SiteOptions,
  ) {
    this.site = new Site(world, programs.io, options, {
      cleared: () => this.expected.cleared(),
    })
  }

  async live({ commands, crash: planned }: Life): Promise<void> {
    this.site.misbehave(planned)
    const tabs = Array.from({ length: TABS }, (_, tab) => tab)
    await Promise.all(
      tabs.map(async (tab) => {
        const mine = commands.filter((each) => each.tab === tab)
        if (mine.length === 0) return
        const page = await this.openPage(`tab${tab}`)
        for (const each of mine) await this.run(page, each)
        // A page that keeps a lock it cannot safely give up only lets others go on by its end.
        this.site.browser.kill(page as Actor)
      }),
    )
    this.site.closeAll()
  }

  /** The user comes back, nothing goes wrong any more, and nothing is lost or left behind. */
  async comeBack(): Promise<{ readonly page: Page; readonly last: ExpectedWorkspace }> {
    await this.site.calmDown()
    const page = await this.openPage("tab0")
    const listed = await this.list(page)
    for (const workspace of this.expected.all) {
      const there = listed?.has(workspace.id) === true
      this.checkKept(workspace, there)
      if (there) await this.read(page, workspace)
    }
    const last = await this.useNewOne(page)
    await this.site.quiet()
    this.checkSwept((await this.list(page)) ?? new Set())
    return { page, last }
  }

  /** The same, and then storage is given back and the bytes of `loss` go missing. */
  async finish(loss: Loss): Promise<void> {
    const { page, last } = await this.comeBack()
    // The Worker that wrote the large file is gone, but may still hold it when its storage goes.
    for (let round = 0; round < TIDY_ROUNDS; round++) {
      await this.write(page, last, FILES[1]!, LARGE)
      await this.tidy(page, last)
    }
    await this.useAgain(page, last)
    if (loss !== Loss.NOTHING) await this.checkLoss(page, last, loss)
    await this.site.quiet()
    await this.remove(page, last)
    await this.list(page)
  }

  private async openPage(id: string): Promise<Page> {
    const page = this.site.open(id, this.programs.page)
    const opfsIo = this.site.ioWorkers(page as Actor)
    await this.site.attempt(page, "start", async (program) => ({ value: program.start(opfsIo) }))
    return page
  }

  private async run(page: Page, { task, pick }: Command): Promise<void> {
    if (!page.alive) return
    if (task === Task.CREATE) return void (await this.create(page))
    if (task === Task.LIST) return void (await this.list(page))
    const known = this.expected.all.filter(({ presence }) => presence !== Presence.GONE)
    const workspace = known[pick % known.length]
    if (!workspace) return void (await this.create(page))
    if (task === Task.REMOVE) return this.remove(page, workspace)
    if (task === Task.READ) return this.read(page, workspace)
    if (task === Task.TIDY) return this.tidy(page, workspace)
    if (task === Task.DELETE_FILE)
      return this.deleteFile(page, workspace, FILES[pick % FILES.length]!)
    const content = { byte: 1 + (pick % 250), size: SIZES[pick % SIZES.length]! }
    return this.write(page, workspace, FILES[pick % FILES.length]!, content)
  }

  private async create(page: Page): Promise<ExpectedWorkspace | undefined> {
    this.created += 1
    const name = `workspace ${this.created}`
    this.expected.creating(name)
    const id = await this.site.attempt(page, "create", (program) => program.create(name))
    if (id === undefined) return undefined
    const workspace = this.expected.created(name, id)
    if (this.site.isOutdated(page as Actor)) workspace.presence = Presence.UNKNOWN
    return workspace
  }

  private async list(page: Page): Promise<ReadonlySet<string> | undefined> {
    const listed = await this.site.attempt(page, "list", (program) => program.list())
    for (const each of listed ?? []) {
      const known = this.expected.listed(each) || this.site.isOutdated(page as Actor)
      const detail = `${each.id}, called ${each.name}`
      this.world.always(WorkspaceCheck.ACCOUNTED, known, "a listing shows a stranger", detail)
    }
    return listed && new Set(listed.map(({ id }) => id))
  }

  private async write(
    page: Page,
    workspace: ExpectedWorkspace,
    file: string,
    content: Content,
  ): Promise<void> {
    const change = workspace.write(file, content)
    await this.about(workspace, page, Task.WRITE, (program) =>
      program.write(workspace.id, file, content, () => {
        if (!this.site.isOutdated(page as Actor)) change.promised()
        this.site.promised()
      }),
    )
    change.ended()
  }

  private async deleteFile(page: Page, workspace: ExpectedWorkspace, file: string): Promise<void> {
    const change = workspace.write(file, undefined)
    const deleted = await this.about(workspace, page, Task.DELETE_FILE, async (program) => {
      return done(await program.deleteFile(workspace.id, file))
    })
    if (deleted && !this.site.isOutdated(page as Actor)) change.promised()
    change.ended()
  }

  private async tidy(page: Page, workspace: ExpectedWorkspace): Promise<void> {
    const [kept, ...others] = FILES
    const changes = others.map((file) => workspace.write(file, undefined))
    changes.push(workspace.write(kept!, TINY))
    const saved = () => {
      if (!this.site.isOutdated(page as Actor)) for (const change of changes) change.promised()
      this.site.promised()
    }
    await this.about(workspace, page, Task.TIDY, async (program) =>
      done(await program.tidy(workspace.id, FILES, saved)),
    )
    for (const change of changes) change.ended()
  }

  private async read(page: Page, workspace: ExpectedWorkspace): Promise<void> {
    const found = await this.about(workspace, page, Task.READ, (program) =>
      program.read(workspace.id, FILES),
    )
    if (!found) return
    const mismatch = workspace.mismatch(found)
    this.world.always(WorkspaceCheck.CONTENT, !mismatch, "a file lost what it held", mismatch)
  }

  private async remove(page: Page, workspace: ExpectedWorkspace): Promise<void> {
    if (workspace.presence === Presence.THERE) workspace.presence = Presence.UNKNOWN
    const removed = await this.about(workspace, page, Task.REMOVE, async (program) => {
      return done(await program.remove(workspace.id))
    })
    if (removed && !this.site.isOutdated(page as Actor)) workspace.presence = Presence.GONE
  }

  /** Do something with `workspace`, which may turn out to be gone if nothing promises it. */
  private about<T>(
    workspace: ExpectedWorkspace,
    page: Page,
    task: Task,
    operation: (program: typeof workspacesPage) => Promise<Outcome<T>>,
  ): Promise<T | undefined> {
    return this.site.attempt(page, task, operation, (code) => {
      if (code !== FailureCode.MISSING) return false
      this.checkKept(workspace, false)
      return true
    })
  }

  private checkKept({ id, presence }: ExpectedWorkspace, there: boolean): void {
    const kept = there || presence !== Presence.THERE
    this.world.always(WorkspaceCheck.KEPT, kept, "a workspace is gone", id)
  }

  private async useNewOne(page: Page): Promise<ExpectedWorkspace> {
    const workspace = await this.create(page)
    // A create that failed has ended the run.
    if (!workspace) throw new Error("The site makes no workspace")
    await this.useAgain(page, workspace)
    return workspace
  }

  private async useAgain(page: Page, workspace: ExpectedWorkspace): Promise<void> {
    await this.write(page, workspace, FILES[0]!, { byte: 7, size: 9000 })
    await this.read(page, workspace)
  }

  /** A read may fail with `CORRUPT_DISK` or give the right bytes, and nothing else. */
  private async checkLoss(page: Page, workspace: ExpectedWorkspace, loss: Loss): Promise<void> {
    this.lose(workspace, loss)
    const found = await this.site.attempt(
      page,
      "read after loss",
      (program) => program.read(workspace.id, FILES),
      (code) => {
        const corrupt = code === FailureCode.CORRUPT
        if (corrupt) this.world.sometimes(LossWitness.NOTICED)
        this.world.always(
          WorkspaceCheck.LOSS,
          corrupt,
          "missing bytes fail with another error",
          code,
        )
        return true
      },
    )
    const mismatch = found && workspace.mismatch(found)
    this.world.always(WorkspaceCheck.LOSS, !mismatch, "missing bytes read as others", mismatch)
  }

  private lose({ id }: ExpectedWorkspace, loss: Loss): void {
    const volume = this.site.volume(id)
    const extents = Array.from({ length: 16 }, (_, extent) => opfsExtentFileName(extent))
    const there = extents.filter((name) => volume.hasFile(name))
    const name = there[this.world.pick("lost extent", there.length)]!
    this.world.note({ lost: loss, file: name })
    if (loss === Loss.EXTENT) return volume.evict(name)
    const bytes = volume.peekFile(name)!
    const blocks = Math.ceil(bytes.byteLength / BLOCK_SIZE)
    const left = this.world.pick("blocks left", blocks) * BLOCK_SIZE
    volume.setFile(name, bytes.slice(0, left))
  }

  private checkSwept(listed: ReadonlySet<string>): void {
    const unlisted = this.site.volumes().filter((id) => !listed.has(id))
    // Known: a `create` that a clear overtakes makes files whose catalog row is gone, and no sweep
    // knows of them.
    this.leftByClear = unlisted.filter((id) => this.site.isMadeTooLate(id))
    const orphans = unlisted.filter((id) => !this.site.isMadeTooLate(id))
    const detail = orphans.join(", ")
    const cause = "a workspace nobody can see keeps its files"
    this.world.always(WorkspaceCheck.SWEPT, orphans.length === 0, cause, detail)
  }
}
