/* In a memory of its own. */
#include "behind.h"

static pid_t begin_child(void) { return fork(); }
int main(int count, char **words) {
  if (count < 2 || strcmp(words[1], "ask")) return behind(count, words);
  begin_to_ask();
  ask();
  look(MIB);
  ask();
  return 0;
}
