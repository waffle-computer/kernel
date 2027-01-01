/* A child that began in a function of its own has children and threads like any other process. */
#include "common.h"
#include <pthread.h>
#include <signal.h>

static _Thread_local int own = 1;
static int data = 1;

static int shows(void *name) {
  dprintf(1, "%s: own %d, data %d\n", (const char *)name, own, data);
  return data;
}
static void *in_thread(void *name) {
  own = 5;
  data++;
  shows(name);
  printf("its child %s\n", end_of(child_of(shows, "the child of the thread")));
  return NULL;
}
static void run_thread(char *name) { pthread_join(start(in_thread, name), NULL); }
static int all(void *unused) {
  (void)unused;
  data = own = 2;
  printf("its child %s\n", end_of(child_of(shows, "the child of the child")));
  data++;
  pid_t child = checked(fork());
  if (child == 0) {
    data++;
    shows("a forked one");
    printf("its child %s\n", end_of(child_of(shows, "the child of the forked one")));
    run_thread("a thread of the forked one");
    _exit(data);
  }
  printf("the forked one %s\n", end_of(child));
  run_thread("a thread");
  child = checked(fork());
  if (child == 0) _exit(shows("one that is forked after it"));
  printf("it %s\n", end_of(child));
  return shows("the child");
}
int main(void) {
  begin();
  pid_t child = child_of(all, NULL);
  printf("the child %s\n", end_of(child));
  shows("its parent");
  return 0;
}
