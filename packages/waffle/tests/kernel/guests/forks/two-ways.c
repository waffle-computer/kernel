/* Forks from two functions: `two-ways often` and `two-ways seldom`. The build is told only of the first. */
#include <stdio.h>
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
int main(int count, char **words) {
  int isOften = count > 1 && strcmp(words[1], "often") == 0;
  return ways[isOften](count) < 0;
}
