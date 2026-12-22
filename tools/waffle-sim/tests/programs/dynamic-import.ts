// Loads a module the bundler cannot see, which would come from the host.
export function load(path: string): Promise<unknown> {
  return import(path)
}
