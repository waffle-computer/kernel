/* What ends a lock, and what doesn't. A holds locks of both kinds, and B sees what is left of them. */
#include "peers.h"
#include <signal.h>
#include <sys/mman.h>

static int held;
static void begin_with_locks(void) {
  begin_peers(8);
  start(B, checked(fork()));
  held = need(open("f", O_RDWR), "f");
  need(flock(held, LOCK_EX | LOCK_NB), "flock");
  need(set_record(held, F_SETLK, F_WRLCK, 0, 0), "F_SETLK");
  printf("at first: %s\n", seen(B, OWN_FILE));
}
static void after(const char *what) { printf("after %s: %s\n", what, seen(B, OWN_FILE)); }

static void closes_copy(void) {
  begin_with_locks();
  int copy = dup(held);
  after("dup");
  close(copy);
  after("the close of the copy");
  need(set_record(held, F_SETLK, F_WRLCK, 0, 0), "F_SETLK");
  close(open("f", O_RDONLY));
  after("the close of another opening");
}
static void replaced(void) {
  begin_with_locks();
  make("g", "g");
  int other = open("f", O_RDONLY), else_file = open("g", O_RDONLY);
  dup2(held, held);
  after("dup2 onto itself");
  dup2(else_file, other);
  after("dup2 onto another opening");
  need(set_record(held, F_SETLK, F_WRLCK, 0, 0), "F_SETLK");
  dup2(else_file, held);
  after("dup2 onto the one that locked");
}
static void unlinked(void) {
  begin_with_locks();
  close(own_file);
  need(set_record(held, F_SETLK, F_WRLCK, 0, 0), "F_SETLK");
  unlink("f");
  after("unlink");
  close(held);
  after("the last close");
}
static void truncated(void) {
  char name[64];
  begin_with_locks();
  need(truncate("f", 4), "truncate");
  after("truncate");
  snprintf(name, sizeof name, "/dev/fd/%d", held);
  need(truncate(name, 3), name);
  after("truncate of /dev/fd");
  snprintf(name, sizeof name, "/proc/self/fd/%d", held);
  need(truncate(name, 2), name);
  after("truncate of /proc/self/fd");
  need(chmod("f", 0444), "chmod");
  say("open with O_TRUNC", open("f", O_WRONLY | O_TRUNC));
  after("an open that failed");
  say("the same of /proc/self/fd", open(name, O_WRONLY | O_TRUNC));
  after("an open that failed");
  struct stat about;
  fstat(held, &about);
  printf("size: %d\n", (int)about.st_size);
}
/* Here the open itself is allowed, and only the truncation fails. */
static void sealed(void) {
  char name[64];
  begin_peers(8);
  held = need(memfd_create("sealed", MFD_ALLOW_SEALING), "memfd_create");
  need(write(held, "sealed", 6), "write");
  start(B, checked(fork()));
  need(set_record(held, F_SETLK, F_WRLCK, 0, 0), "F_SETLK");
  need(fcntl(held, F_ADD_SEALS, F_SEAL_SHRINK), "F_ADD_SEALS");
  now(B, on(held, record(F_SETLK, F_WRLCK, 0, 0)));
  snprintf(name, sizeof name, "/proc/self/fd/%d", held);
  say("open with O_TRUNC", open(name, O_RDWR | O_TRUNC));
  now(B, on(held, record(F_SETLK, F_WRLCK, 0, 0)));
}

/* A child that holds both. */
static pid_t holder(void) {
  int ready[2];
  need(pipe(ready), "pipe");
  pid_t child = checked(fork());
  if (child == 0) {
    held = open("f", O_RDWR);
    int locked = flock(held, LOCK_EX | LOCK_NB) == 0 && set_record(held, F_SETLK, F_WRLCK, 0, 0) == 0;
    tell(ready[1], locked ? 'y' : 'n');
    for (;;) pause();
  }
  printf("the child has both: %c\n", hear(ready[0]));
  return child;
}
static void killed(void) {
  begin_peers(8);
  for (int round = 0; round < 2; round++) {
    pid_t child = holder();
    send_to(child, round == 0 ? SIGKILL : SIGTERM);
    printf("%s\n", news_of(child, 0));
    char text[40];
    probe(own_file, text, sizeof text);
    printf("the first look after the wait: %s\n", text);
  }
}
static void stopped(void) {
  begin_peers(8);
  pid_t child = holder();
  char text[40];
  send_to(child, SIGSTOP);
  const char *news = news_of(child, WUNTRACED);
  probe(own_file, text, sizeof text);
  printf("%s: %s\n", news, text);
  if (strncmp(news, "stopped", 7) != 0) return;
  send_to(child, SIGCONT);
  news = news_of(child, WCONTINUED);
  probe(own_file, text, sizeof text);
  printf("%s: %s\n", news, text);
  if (strcmp(news, "continued") != 0) return;
  send_to(child, SIGKILL);
  printf("%s\n", news_of(child, 0));
}

static const struct scene SCENES[] = {
    {"closes-copy", closes_copy}, {"dup2-over", replaced}, {"unlinked", unlinked}, {"truncated", truncated},
    {"sealed", sealed},           {"killed", killed},     {"stopped", stopped},
};
int main(int argc, char **argv) { return PLAY(SCENES, argv[1]); }
