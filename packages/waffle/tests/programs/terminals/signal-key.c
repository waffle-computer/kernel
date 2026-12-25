/* A key that sends a signal, typed while nobody reads what programs print. The signal comes at once all the same. */
#include "common.h"

static pid_t copy(void) { return fork(); }

static void prints(void) {
  static char many[4096];
  memset(many, 'x', sizeof many);
  say("prints");
  while (write(slave, many, sizeof many) > 0) continue;
}
/* The last bytes that the master gets. */
static const char *last_of(int fd, size_t wanted) {
  static char bytes[65536];
  char last[LONG_TEXT + 1] = "";
  size_t held = 0;
  while (events_of(fd, POLLIN, QUIET_MS)[0] == 'i') {
    ssize_t count = read(fd, bytes, sizeof bytes);
    if (count <= 0) break;
    size_t more = (size_t)count < wanted ? (size_t)count : wanted;
    size_t kept = held + more > wanted ? wanted - more : held;
    memmove(last, last + held - kept, kept);
    memcpy(last + kept, bytes + count - more, more);
    held = kept + more;
  }
  return quoted(last, (ssize_t)held);
}
static const char *keys;
static void types_there(void) {
  struct job job = start_in_front(prints);
  until_in(job, "prints");
  fill_up();
  put(master, keys);
  printf("%s", end_of(job));
  printf(", the last bytes %s\n", last_of(master, 2));
}
static void types(const char *name, const char *what) {
  keys = what;
  printf("%s: ", name);
  in_session(types_there);
}
static void full(void) {
  types("alone", "\003");
  types("behind a letter", "a\003");
  types("behind a line", "line\n\003");
  types("behind a quoted one", "\026\003\003");
}

/* With NOFLSH nothing is thrown away. */
static void keeps_there(void) {
  local_modes(slave, NOFLSH, 0);
  struct job job = start_in_front(prints);
  until_in(job, "prints");
  fill_up();
  put(master, "\003");
  puts(end_of(job));
}
static void keeps(void) { in_session(keeps_there); }

int main(int count, char **args) {
  static const struct scene scenes[] = {{"full", full}, {"keeps", keeps}, {0}};
  return play(count, args, scenes);
}
