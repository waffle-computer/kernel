/*
 * A program with threads that says that it has begun before it does anything else, and ends with its input. So when nothing of it is in
 * the output, it never ran.
 */
#include <pthread.h>
#include <unistd.h>

static void *nothing(void *unused) { return unused; }

__attribute__((constructor(101))) static void begin(void) {
  if (write(STDOUT_FILENO, "begun\n", 6) != 6) _exit(2);
}
int main(void) {
  char byte;
  pthread_t thread;
  while (read(STDIN_FILENO, &byte, 1) == 1) continue;
  return pthread_create(&thread, NULL, nothing, NULL) || pthread_join(thread, NULL);
}
