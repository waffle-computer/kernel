/* Limits of 64 bits, for a process, its child and the program that it becomes. */
#include "common.h"
#include <stdint.h>
#include <sys/resource.h>

static void show(const char *who) {
  struct rlimit is;
  must(getrlimit(RLIMIT_CORE, &is), "getrlimit");
  printf("%s: %llx %llx\n", who, (unsigned long long)is.rlim_cur, (unsigned long long)is.rlim_max);
}
static void set(unsigned long long soft, unsigned long long hard) {
  struct rlimit wanted = {soft, hard};
  printf("%llx %llx is %s\n", soft, hard, answer(setrlimit(RLIMIT_CORE, &wanted)));
  show("now");
}

int main(int count, char **args) {
  begin();
  if (count > 1) {
    show(args[1]);
    return 0;
  }
  /* No hard limit rises again, so the largest one is first. The third can't be told from its neighbours in a `double`. */
  const uint64_t odd = (UINT64_C(1) << 53) + 1;
  set(UINT64_MAX - 1, UINT64_MAX - 1);
  set(INT64_MAX, INT64_MAX);
  set(odd, odd);
  set(5, odd + 1);
  set(odd + 1, odd);
  set(0, odd);
  pid_t child = checked(fork());
  if (child == 0) {
    show("a child");
    return 0;
  }
  must(waitpid(child, NULL, 0), "waitpid");
  execlp(args[0], args[0], "another program", (char *)NULL);
  give_up("exec");
}
