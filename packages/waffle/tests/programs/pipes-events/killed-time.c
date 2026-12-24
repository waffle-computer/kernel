/* The processor's time of a child that is killed: its parent gets it once, up to the kill and no more. */
#include "common.h"
#include <signal.h>

enum { WORK_MS = 200, LATER_MS = 300, TICK_MS = 10 };

/* The time of this process, or of the children that it waited for, from `/proc/self/stat`. */
static long used_ms(int is_of_children) {
  char text[1024] = {0};
  unsigned long own[2], children[2];
  int fd = sure(open("/proc/self/stat", O_RDONLY), "open");
  sure(read(fd, text, sizeof text - 1), "read");
  close(fd);
  const char *fields = strrchr(text, ')');
  if (fields == NULL || sscanf(fields + 2, "%*c %*d %*d %*d %*d %*d %*u %*u %*u %*u %*u %lu %lu %lu %lu", &own[0], &own[1],
                               &children[0], &children[1]) != 4)
    give_up("/proc/self/stat");
  return (long)(is_of_children ? children[0] + children[1] : own[0] + own[1]) * TICK_MS;
}
static long now_ms(void) {
  struct timespec now;
  clock_gettime(CLOCK_MONOTONIC, &now);
  return now.tv_sec * 1000 + now.tv_nsec / MS_NS;
}
static volatile unsigned sum;
static void step(void) {
  for (unsigned each = 0; each < 100000; each++) sum += each;
}

/* Time that is counted twice is more than what has passed since the child began. */
static void working(void) {
  int up[2];
  sure(pipe(up), "pipe");
  const long begun = now_ms();
  pid_t child = checked(fork());
  if (child == 0) {
    while (used_ms(0) < WORK_MS) step();
    tell(up[1], 'r');
    /* No call from here on, so nothing but the kill ends this. */
    for (;;) step();
  }
  hear(up[0]);
  rest(LATER_MS);
  send_to(child, SIGKILL);
  printf("%s\n", news_of(child));
  const long got = used_ms(1), passed = now_ms() - begun;
  printf("all of its time: %d, and once: %d\n", got >= WORK_MS, got <= passed + 2 * TICK_MS);
}

/* It waits when the kill comes. That wait is no time of the processor. */
static void waiting(void) {
  int up[2], never[2];
  long used = 0;
  sure(pipe(up), "pipe");
  sure(pipe(never), "pipe");
  pid_t child = checked(fork());
  if (child == 0) {
    while ((used = used_ms(0)) < WORK_MS) step();
    write(up[1], &used, sizeof used);
    hear(never[0]);
    _exit(0);
  }
  sure(read(up[0], &used, sizeof used), "read");
  rest(LATER_MS);
  send_to(child, SIGKILL);
  printf("%s\n", news_of(child));
  const long got = used_ms(1);
  printf("all of its time: %d, and nothing for the wait: %d\n", got >= WORK_MS, got < used + LATER_MS / 2);
}

int main(int count, char **args) {
  static const struct scene scenes[] = {{"working", working}, {"waiting", waiting}};
  begin();
  return PLAY(scenes, args[1]);
}
