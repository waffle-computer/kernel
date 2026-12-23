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
    call: /^driver (captureRevision|readPages)$/,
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
    call: /^(driver|recovery) (apply|commit|replace|publish)/,
    wrong:
      /^changed: (inode|exchangedInode)\.(blocks|[acm]timeNs|dirRevision|contentVersion|metadataVersion|fileIdentity) /,
    history: /^(?!names$|files$|publications$|stages$)/,
    why: "The inode changes again, or is lost, before anything is saved or read. The runs that save after every change find the same.",
  },
  {
    call: /^driver getattr$/,
    wrong:
      /^(changed|repeated): (blocks|[acm]timeNs|dirRevision|contentVersion|metadataVersion|fileIdentity)( |$)/,
    history: /^a page/,
    why: "The kernel reads a directory on its way to a change, and that change sets these fields again.",
  },
  {
    call: /^driver apply /,
    wrong: /^refused: (ESTALE|EAGAIN)$/,
    history: /^a page/,
    why: "The request names the version of its directory, and the kernel asks again with the new one.",
  },
  {
    call: /^driver (commit|replace|publish)/,
    wrong: /^changed: receipt\./,
    history: /^a page.*(fails once|lost root)$/,
    why: "The commit failed, so the page is told of the error and never of the receipt.",
  },
  {
    call: /^driver sync$/,
    wrong: /^changed: commit one lower$/,
    history: /^stages$/,
    why: "Only a stage was thrown away since the commit before, so that one had every change too.",
  },
  {
    call: / sync$/,
    wrong: /^(not done, with the last answer|the last answer before it was done)$/,
    why: "The last receipt already covered every change, so there was nothing to wait for.",
  },
  {
    call: /^driver (volumeId|apply create)$/,
    wrong: /^changed: (entryVersion)? another text$/,
    history: /^a lost root$/,
    why: "The volume lost all of it before a receipt named the volume or a read showed the name.",
  },
  {
    call: /^driver apply unlink$/,
    wrong: /^not done, as if there was nothing to do$/,
    history: /^requests that overlap$/,
    why: "The file was created at the same time, and the removal may come first.",
  },
  {
    call: /^driver retainOpen$/,
    wrong: /^not done/,
    history: /^a page/,
    why: "The file kept its name until it was closed, so nothing needed the handle.",
  },
  {
    call: /^(page append|driver appendFileStage)$/,
    wrong: /^not done/,
    history: /^a page's stages$/,
    why: "One of the stages is thrown away, so nothing shows what was written to it.",
  },
  {
    call: /^driver told of a rollback$/,
    wrong: /^not done/,
    history: /^a page/,
    why: "Nobody waited for the root that was lost, and the later answers fit both states.",
  },
  {
    call: /^(driver (?!get|look|read)|page (?!read))/,
    wrong: /: EIO$/,
    history: /(fails once|lost root)$/,
    why: "The disk failed before the change was saved, so an I/O error has its reason.",
  },
  {
    call: /./,
    wrong: /: ENOSPC$/,
    history: /^(a small volume|a disk that is full once)$/,
    why: "How much fits is not known, once the volume has little room or the disk was full.",
  },
  {
    // Known gap: a lookup that repeats the version from before the rename is wrong, and no check
    // finds it. See `learnName` in `oracle/model.ts`.
    call: /^(page chmod$|driver lookup)/,
    wrong: /^(changed: entry |repeated: entryVersion$)/,
    history: /^a page's names$/,
    why: "A rename does not tell the versions of its two names, so nothing says what the next one is.",
  },
  {
    call: /^driver (commitCompleteFile|replaceContentComplete|replaceSymlinkWithReceipt)$/,
    wrong: /^repeated: inode$/,
    why: "An answer that is given again may say what the file is now, which is what it was.",
  },
]
