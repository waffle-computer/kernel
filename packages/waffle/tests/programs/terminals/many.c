/* Many terminals at once, and their numbers. */
#include "common.h"

static pid_t copy(void) { return fork(); }

enum { MOST = 60 };
static int new_master(void) {
  int fd = posix_openpt(O_RDWR | O_NOCTTY);
  if (fd < 0) return fd;
  if (grantpt(fd) != 0 || unlockpt(fd) != 0) give_up("unlock");
  return fd;
}
static int number_of(int fd) {
  int number = -1;
  return ioctl(fd, TIOCGPTN, &number) == 0 ? number : -1;
}
static const char *name_of(int number) {
  char *name = text();
  snprintf(name, TEXT_BYTES, "/dev/pts/%d", number);
  return name;
}
/* A number is free again when the master has gone and nobody has the slave open. */
static void numbers(void) {
  int fds[3], all[3];
  for (int at = 0; at < 3; at++) all[at] = number_of(fds[at] = new_master());
  printf("three numbers: %d\n", all[0] != all[1] && all[1] != all[2] && all[0] != all[2]);
  int held = open(name_of(all[1]), O_RDWR | O_NOCTTY);
  close(fds[1]);
  printf("without its master: open %s\n", did(open(name_of(all[1]), O_RDWR | O_NOCTTY)));
  int other = new_master();
  printf("while somebody has it open its number is taken: %d\n", number_of(other) != all[1]);
  close(held);
  close(other);
  int last = new_master();
  printf("then it is free: %d\n", number_of(last) == all[1]);
}
/*
 * Linux has room for thousands. Where there is less, the next one is refused with ENOSPC, all others go on, and one that
 * is given back is enough for a new one.
 */
static void too_many(void) {
  static int fds[MOST];
  int count = 0, work = 0;
  while (count < MOST && (fds[count] = new_master()) >= 0) count++;
  int error = count < MOST ? errno : ENOSPC;
  for (int at = 0; at < count; at++) {
    int end = open(name_of(number_of(fds[at])), O_RDWR | O_NOCTTY);
    char letter = (char)('a' + at % 26), out = 0;
    write(end, &letter, 1);
    work += read(fds[at], &out, 1) == 1 && out == letter;
    close(end);
  }
  printf("at least 20: %d, all of them work: %d, one too many: %s\n", count >= 20, work == count, error_name(error));
  close(fds[count / 2]);
  int again = new_master();
  printf("after one is given back: %s\n", did(again));
}

int main(int count, char **args) {
  static const struct scene scenes[] = {{"numbers", numbers}, {"too-many", too_many}, {0}};
  return play(count, args, scenes);
}
