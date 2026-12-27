/** The page's own calls to the file store, and what it makes in there for the system. */
import { FilesInRust } from "./files-in-rust.ts"
import { ImageInRust } from "./install/image-in-rust.ts"
import { ListsInRust, type Patient } from "./lists-in-rust.ts"
import { MountsInRust } from "./mounts-in-rust.ts"
import { PAGE_ITSELF, type PageCore } from "./page.ts"
import { PlacesInRust } from "./install/places-in-rust.ts"
import { SystemInRust } from "./install/system-in-rust.ts"

export class PageFilesInRust extends FilesInRust {
  /** For `installImage`. */
  readonly image: ImageInRust
  readonly mounts: MountsInRust
  readonly system: SystemInRust
  private readonly lists: ListsInRust

  constructor(core: PageCore, slot = PAGE_ITSELF) {
    super(core, slot)
    this.lists = new ListsInRust(core)
    this.image = new ImageInRust(core, this, this.lists)
    this.mounts = new MountsInRust(core, this)
    this.system = new SystemInRust(this.lists)
  }
  /** For `Places`. */
  placesOf(files: Patient): PlacesInRust {
    return new PlacesInRust(this.core, this, this.lists, files)
  }
}
