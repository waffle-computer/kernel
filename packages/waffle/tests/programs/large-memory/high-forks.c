/* It forks with the memory that it begins with, and with one above 2 GiB. LARGE_THREADS_MEMORY tells the build of that. */
#include "large.h"
#include <pthread.h>

enum { MARK = 0x5a, OF_PARENT = 6, OF_CHILD = 7, LOST = 77 };

static void *nothing(void *unused) { return unused; }
/*
 * The status of a child that finds what its parent wrote before the fork, or -1 when there is none. It waits until that has changed
 * its own, so both need their memory at once.
 */
static int child_sees(char *mark) {
  int ends[2];
  char byte = 0;
  if (pipe(ends)) give_up("pipe");
  *mark = MARK;
  fflush(stdout);
  pid_t child = fork();
  if (child < 0) return -1;
  if (child == 0) {
    close(ends[1]);
    if (read(ends[0], &byte, 1) != 1) _exit(LOST);
    int found = *mark;
    *mark = OF_CHILD;
    _exit(found);
  }
  *mark = OF_PARENT;
  if (write(ends[1], &byte, 1) != 1) give_up("write");
  int found = status_of(child);
  return *mark == OF_PARENT ? found : -2;
}
int main(void) {
  pthread_t thread;
  if (pthread_create(&thread, NULL, nothing, NULL) || pthread_join(thread, NULL)) give_up("thread");
  printf("a child with 1 GiB: %d\n", child_sees(take(MIB) + MIB - 1) == MARK);
  /* A browser may have no room for a copy of so much. */
  int found = child_sees(room_above());
  printf("a child with more, or none: %d\n", found == MARK || (found == -1 && errno == ENOMEM));
  puts("it goes on");
  return 0;
}
