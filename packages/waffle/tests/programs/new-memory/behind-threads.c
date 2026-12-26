/* In a memory that its threads share. */
#include "behind.h"
#include <pthread.h>

static void *nothing(void *unused) { return unused; }
static void *grow_and_ask(void *unused) {
  /* The stack of this thread may have taken what was behind the end before. */
  end = sbrk(0);
  ask();
  look(MIB);
  ask();
  return unused;
}
static void in_thread(void *(*run)(void *)) {
  pthread_t thread;
  pthread_create(&thread, NULL, run, NULL);
  pthread_join(thread, NULL);
}
static pid_t begin_child(void) { return fork(); }
int main(int count, char **words) {
  if (count < 2 || strcmp(words[1], "ask")) {
    in_thread(nothing);
    return behind(count, words);
  }
  begin_to_ask();
  ask();
  in_thread(grow_and_ask);
  /* This thread did not grow. */
  ask();
  return 0;
}
