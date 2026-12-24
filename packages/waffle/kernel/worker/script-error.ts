/** Why a Worker's script does not run. The browser gives no reason when it can't load it. */
export const reasonOf = (script: string, { message }: Partial<ErrorEvent>): string =>
  message === undefined || message === ""
    ? `cannot load ${script}. The app has to serve it.`
    : message
