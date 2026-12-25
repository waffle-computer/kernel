#include "../linking/library.h"
#include "names.h"

static const char *const texts[] = {"it has its own text"};
static const char *text(void) { return texts[0]; }
FOR_ALL const char *twin(void) { return "the second one's"; }
static const char *asks_twin(void) {
  const char *(*volatile address)(void) = twin;
  return address();
}

static const struct second all = {text, asks_twin};
__attribute__((constructor)) static void construct(void) {
  library_checkpoint();
  names_second(&all);
}
