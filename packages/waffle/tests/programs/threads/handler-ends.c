/* The same in a program with threads, which waits for a word of memory that nobody changes. */
#include "common.h"
#include "../handlers/ends.h"
#include "futex.h"
#include <pthread.h>
#include <signal.h>

static void *does_nothing(void *arg) { return arg; }
static void on_word(void) {
  pthread_join(start(does_nothing, NULL), NULL);
  tell(line[1], 'b');
  wait_32(&narrow, 0, FOREVER);
}
int main(int count, char **args) {
  begin();
  tell_of(args[1], on_word);
  return 0;
}
/* `fork()` is called in a header, and the build looks for it here. */
