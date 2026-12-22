import { ClientFiles, type Browser } from "../simulator.ts"
import type { KernelFiles, KernelStep } from "./light-protocol.ts"

/** The marks of the workspace's files, in each of the versions the site's files have had. */
export class WorkspaceFiles {
  private readonly tokens = new Map<number, string>()
  private lastStamp = 0

  constructor(
    private readonly browser: Browser,
    /** Called each time a kernel opened or closed the files. */
    readonly changed: () => void,
  ) {}

  /** The files as a kernel that starts now reaches them. */
  reach(kernel: string, pace: (step: KernelStep) => number): ReachedFiles {
    return new ReachedFiles(this, new ClientFiles(this.browser.origin), kernel, pace)
  }

  get version(): number {
    return this.browser.origin.filesVersion
  }

  tokenOf(version: number): string | undefined {
    return this.tokens.get(version)
  }

  stamp(version: number, kernel: string): string {
    this.lastStamp += 1
    const token = `${kernel}:${this.lastStamp}`
    this.tokens.set(version, token)
    return token
  }

  /** Whether anyone but the owner of `mine` has the site's present files open. */
  heldBeside(mine: ClientFiles): boolean {
    const { openFiles } = this.browser.origin
    return Array.from(openFiles).some((files) => files !== mine && files.current)
  }
}

/** The files one kernel opens. They stay those the site had when the kernel started. */
export class ReachedFiles implements KernelFiles {
  private readonly version: number

  constructor(
    private readonly site: WorkspaceFiles,
    private readonly files: ClientFiles,
    private readonly kernel: string,
    readonly pace: (step: KernelStep) => number,
  ) {
    this.version = site.version
  }

  get busy(): boolean {
    return this.site.heldBeside(this.files)
  }

  get exist(): boolean {
    return this.site.tokenOf(this.site.version) !== undefined
  }

  get own(): boolean {
    return this.files.current
  }

  get isOpen(): boolean {
    return this.files.open
  }

  /** The browser deleted these files when an older page closed its own. */
  get isWiped(): boolean {
    return this.files.deleted
  }

  get token(): string | undefined {
    return this.site.tokenOf(this.site.version)
  }

  open(): void {
    this.files.hold()
    this.site.changed()
  }

  close(): void {
    this.files.close()
    this.site.changed()
  }

  stamp(): string {
    return this.site.stamp(this.version, this.kernel)
  }
}
