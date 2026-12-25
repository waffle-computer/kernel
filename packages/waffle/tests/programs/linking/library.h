/* What the libraries of these programs get from their program, which has it from `core.h`. */
#include <stddef.h>

/* A signal can stop a library here, also when it computes. */
void library_checkpoint(void);

/* What a library tells its program about itself. */
struct plugin {
  const char *name;
  int (*sum)(const int *numbers, size_t count);
  void (*work)(void);
};
void plugin_register(const struct plugin *plugin);
