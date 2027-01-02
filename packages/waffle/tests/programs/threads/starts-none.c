/*
 * starts-none: a program for threads that starts none, and forks. Nothing calls `in_parallel`, so the linker drops the import that starts
 * a thread, and keeps the exported function in which one would begin.
 */
#include <pthread.h>
#include <stdio.h>
#include <sys/wait.h>
#include <unistd.h>

static void *work(void *value) { return value; }
int in_parallel(void) {
  pthread_t thread;
  return pthread_create(&thread, NULL, work, NULL) || pthread_join(thread, NULL);
}
int main(void) {
  int here = 1, status;
  pid_t child = fork();
  if (child == 0) _exit(here + 6);
  here++;
  if (child < 0 || waitpid(child, &status, 0) != child) return 1;
  printf("the child ends with %d, and the parent has %d\n", WEXITSTATUS(status), here);
  return 0;
}
