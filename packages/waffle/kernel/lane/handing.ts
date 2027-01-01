/** How the Worker that answers all lanes hands a program to the Worker that waits for it. The page decides, see `sent-ports.ts`. */
export const Handing = {
  /** Over a port between the two, so the program starts whatever the page is doing. */
  Port: "port",
  /** As a message to the page, which passes it on. */
  Page: "page",
} as const
export type Handing = (typeof Handing)[keyof typeof Handing]

/** What moves along with the lane of a Worker. */
export const movedWith = ({ port }: { readonly port?: MessagePort | undefined }): MessagePort[] =>
  port ? [port] : []
