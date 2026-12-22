/** Wrong answers that no check has to find, and why. */
export interface Accepted {
  readonly call: RegExp
  readonly wrong: RegExp
  /** Every history when left out. */
  readonly history?: RegExp
  readonly why: string
}

/** Each entry has to be needed: a whole sweep fails when one is not. */
export const ACCEPTED: readonly Accepted[] = [
  {
    call: /^(driver|recovery) collectGarbage$/,
    wrong: /^(changed|repeated): /,
    why: "A collection counts for a log. What it gave back is judged on the disk.",
  },
  {
    call: /^recovery statfs$/,
    wrong: /^changed: /,
    why: "The room is only asked for to explain a refusal. The disk is judged by what uses it.",
  },
  {
    call: /./,
    wrong: /^(changed|repeated): unfrozenBlocks/,
    why: "How much waits to be saved is a hint for when to save, and promises nothing.",
  },
  {
    call: / (open|openFileStage|new stage|root|captureRevision|retainOpen)$/,
    wrong: /^done twice$/,
    why: "A handle too many keeps space until the next mount, which cleans up whatever is left.",
  },
  {
    call: / (releaseOpen|releaseRevision|relinquish|close)$/,
    wrong: /^(not done|the last answer)/,
    why: "A handle that is not given back keeps space until the next mount. Nothing sooner is promised.",
  },
  {
    call: / (sync|collectGarbage|abortFileStage|release|releaseOpen|releaseRevision|relinquish|told of a rollback|.* landing)$/,
    wrong: /^done twice$/,
    why: "To ask again for what is already so changes nothing.",
  },
  {
    call: / (appendFileStage|append|finish|close)$/,
    wrong: /^the last answer before it was done$/,
    why: "Requests about one stage or file are served in order, so the next one waits for this one.",
  },
  {
    call: /^driver lookup of tmp$/,
    wrong: /./,
    why: "A mount adds /tmp if it can. Without it the kernel starts all the same.",
  },
  {
    call: /^driver lookup of /,
    wrong: /^(changed|repeated|not done|wrote to its input)/,
    why: "Before it publishes, the kernel only asks whether the name is taken.",
  },
  {
    call: /^driver (captureRevision|readPages|lookup of .*)$/,
    wrong: /^(refused|done, but refused): (ENOENT|ENOTSUP|ESTALE)$|^(not done|the last answer)/,
    why: "The kernel then asks again, or reads the file in ranges.",
  },
  {
    call: /^driver readPages$/,
    wrong: /^changed: (\d+ (another last byte|one longer|one shorter)| its last item twice)$/,
    why: "What lies behind the end of the file or of the page is never handed on.",
  },
  {
    call: / apply (unlink|rmdir|replaceSymlink)$/,
    wrong:
      /^changed: (inode|replacedInode)\.(blocks|ctimeNs|dirRevision|contentVersion|metadataVersion|fileIdentity) /,
    why: "The inode is gone with its last name, so nothing can show these fields again.",
  },
  {
    call: /^(driver|recovery) apply /,
    wrong:
      /^changed: inode\.(blocks|ctimeNs|mtimeNs|dirRevision|contentVersion|metadataVersion|fileIdentity) /,
    history: /^(a recovery|changes that share a commit)$/,
    why: "The inode changes again before anything is saved or read. The histories that save after every change find the same.",
  },
  {
    call: /^page chmod$/,
    wrong: /^changed: entry /,
    history: /^a page's names$/,
    why: "A rename does not tell the versions of its two names, so nothing says what the next one is.",
  },
  {
    call: /^driver replace(ContentComplete|SymlinkWithReceipt)$/,
    wrong: /^repeated: inode$/,
    why: "An answer that is given again may say what the file is now, which is what it was.",
  },
]
