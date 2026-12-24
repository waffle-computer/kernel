/* `grows` with memory that threads share, which is another kind of memory in WebAssembly. A second thread grows it. */
#include <pthread.h>
#include "common.h"
#include <signal.h>

enum { MUCH = 24 << 20 };
static int data[2];
static volatile int is_grown;

static void *grow(void *unused) {
  (void)unused;
  /* The first thread waits in its read by now, or soon, and both have to be right. */
  state_until("/proc/self/stat", 'S');
  volatile char *more = malloc(MUCH);
  for (int at = 0; at < MUCH; at += 4096) more[at] = 1;
  is_grown = more[0];
  tell(data[1], 'x');
  return NULL;
}
int main(void) {
  begin();
  two_ends(data);
  char *place = malloc(16);
  memset(place, '-', 16);
  pthread_t thread;
  if (pthread_create(&thread, NULL, grow, NULL) != 0) return 1;
  ssize_t count = read(data[0], place + 8, 1);
  pthread_join(thread, NULL);
  printf("grown: %d, read %zd: %.16s\n", is_grown, count, place);
  return 0;
}
