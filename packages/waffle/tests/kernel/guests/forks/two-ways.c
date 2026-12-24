/*
 * Forks from two functions: `two-ways often` and `two-ways seldom`. The build is told only of the first. Built with threads,
 * it has a second one that rests while the first one forks. With one word more the second one forks.
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

static int ended(pid_t child) {
  int status = 0;
  return child > 0 && waitpid(child, &status, 0) == child && WIFEXITED(status) ? WEXITSTATUS(status) : -1;
}
/* Both keep something of their own over the fork. */
static int often(int count) {
  int kept[4] = {count, count + 1, count + 2, count + 3};
  pid_t child = fork();
  if (child == 0) _exit(kept[count]);
  return printf("often %d %d\n", ended(child), kept[3]);
}
static int seldom(int count) {
  long kept = count * 100L;
  pid_t child = fork();
  if (child == 0) _exit((int)(kept % 77));
  return printf("seldom %d %ld\n", ended(child), kept);
}
/* No compiler knows which one is called, so neither becomes a part of `main`. */
static int (*volatile const ways[])(int) = {seldom, often};
enum { WORDS = 2 };

#ifdef WITH_THREADS
#include <pthread.h>
static void *rests(void *unused) {
  for (;;) pause();
}
static void *forks(void *way) {
  ways[way != NULL](WORDS);
  return NULL;
}
static void start_other(int isOften, int forksThere) {
  pthread_t other;
  if (pthread_create(&other, NULL, forksThere ? forks : rests, isOften ? &other : NULL) != 0) _exit(98);
  if (!forksThere) return;
  pthread_join(other, NULL);
  exit(0);
}
#endif

int main(int count, char **words) {
  int isOften = count > 1 && strcmp(words[1], "often") == 0;
#ifdef WITH_THREADS
  start_other(isOften, count > WORDS);
#endif
  return ways[isOften](WORDS) < 0;
}
