import {
  Head,
  InodeField as I,
  DentryField as D,
  PageField as P,
  END,
} from "../../../kernel/tables/store.ts"
import { HandleField as H } from "../core.ts"
import type { Say, Tables } from "./tables.ts"

export function listsOf({ w, at }: Tables, say: Say) {
  /** Rows of the lists for the disk end with `END`, because 0 says there that a row is on none. */
  const chain = (
    what: string,
    head: number,
    table: number,
    words: number,
    link: number,
    limit: number,
    end = 0,
  ): Set<number> => {
    const seen = new Set<number>()
    for (let i = w[head]!; i !== end; i = w[table + i * words + link]!) {
      if (seen.has(i) || !(i > 0 && i < limit)) {
        say(`${what} list broken at ${i}`)
        break
      }
      seen.add(i)
    }
    return seen
  }
  const freeInodes = chain("free inode", Head.INODE_FREE, at.inode, I.WORDS, I.DIRTY, at.inodes)
  const freeDentries = chain(
    "free dentry",
    Head.DENTRY_FREE,
    at.dentry,
    D.WORDS,
    D.NEXT,
    at.dentries,
  )
  const freePages = chain("free page", Head.PAGE_FREE, at.pageTable, P.WORDS, P.NEXT, at.pages)
  const freeHandles = chain("free handle", Head.HANDLE_FREE, at.handle, H.WORDS, H.NEXT, at.handles)
  const dying = chain("dying file", Head.DYING, at.inode, I.WORDS, I.NEXT_DYING, at.inodes)
  const dirtyInodes = chain(
    "dirty inode",
    Head.DIRTY_INODES,
    at.inode,
    I.WORDS,
    I.DIRTY,
    at.inodes,
    END,
  )
  const dirtyDentries = chain(
    "dirty dentry",
    Head.DIRTY_DENTRIES,
    at.dentry,
    D.WORDS,
    D.DIRTY,
    at.dentries,
    END,
  )
  const dirtyPages = chain(
    "dirty page",
    Head.DIRTY_PAGES,
    at.pageTable,
    P.WORDS,
    P.NEXT,
    at.pages,
    END,
  )
  return {
    freeInodes,
    freeDentries,
    freePages,
    freeHandles,
    dying,
    dirtyInodes,
    dirtyDentries,
    dirtyPages,
  }
}
export type Lists = ReturnType<typeof listsOf>
