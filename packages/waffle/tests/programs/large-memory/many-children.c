/* A small program with threads whose children all wait at the same time, so that each of them needs a memory, and so does their parent. */
#include <errno.h>
#include <pthread.h>
#include <stdio.h>
#include <sys/wait.h>
#include <unistd.h>

/* The kernel has 32 memories for programs with threads. */
enum { MANY = 40, FEW = 8, LOST = 77 };

static void *nothing(void *unused) { return unused; }
/* Whether each of so many children has ended well. */
static int end_well(int children) {
  int right = 0, status;
  while (wait(&status) > 0) right += status == 0;
  return right == children;
}
int main(void) {
  pthread_t thread;
  int ends[2], ready[2];
  char byte = 0;
  if (pthread_create(&thread, NULL, nothing, NULL) || pthread_join(thread, NULL)) return LOST;
  if (pipe(ends) || pipe(ready)) return LOST;
  int made = 0, why = 0;
  while (made < MANY && !why) {
    pid_t child = fork();
    if (child == 0) {
      close(ends[1]);
      if (write(ready[1], &byte, 1) != 1) _exit(LOST);
      _exit(read(ends[0], &byte, 1) == 0 ? 0 : LOST);
    }
    if (child < 0) why = errno;
    /* From here on the child waits, or will soon. */
    else if (++made && read(ready[0], &byte, 1) != 1) return LOST;
  }
  printf("many have begun: %d\n", made >= FEW);
  printf("all of them, or there was no memory: %d\n", made == MANY || why == ENOMEM);
  close(ends[1]);
  printf("each has ended well: %d\n", end_well(made));
  pid_t child = fork();
  if (child == 0) _exit(0);
  printf("there is room for the next one: %d\n", child > 0 && end_well(1));
  puts("it goes on");
  return 0;
}
