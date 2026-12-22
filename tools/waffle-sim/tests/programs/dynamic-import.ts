// Loads a module the bundler cannot see, which would come from the host.
void import(`./chunk-${performance.now()}.js`)
