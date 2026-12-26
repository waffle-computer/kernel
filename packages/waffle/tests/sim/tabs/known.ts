/**
 * What is known to be wrong with tabs that share a workspace and not repaired yet. A search goes on past one of these only where
 * everything is exactly as it says here, and reaches it as a rare state then. Whoever repairs one takes it out.
 */
export const Known = {
  /**
   * A page has ended its disk Worker, and the browser takes long for that. So the page takes the volume's lock away from it, but first
   * looks whether that Worker has it. When the Worker ends just then, the next tab in line gets the lock, and loses it to that page.
   * It still has the only open file, and leads on. The page leads too, waits for the file, and says after a while that it can't have it.
   */
  TAKES_FROM_THE_NEXT: "known.the-lock-of-a-dead-worker-is-taken-from-the-next-one",
  /**
   * A page takes the lock away from its own disk Worker in the same way, and Chromium stops the page just then. The page has the volume
   * itself now, and no other tab can start until somebody looks at that page or closes it.
   */
  STOPPED_TAKING: "known.a-page-is-stopped-as-it-takes-the-lock-from-its-own-worker",
} as const
export type Known = (typeof Known)[keyof typeof Known]
