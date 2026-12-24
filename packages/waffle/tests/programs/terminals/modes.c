/* Who may open a terminal, and who may change that. */
#include "common.h"
#include <sys/stat.h>
#include <sys/sysmacros.h>

static pid_t copy(void) { return fork(); }

enum { PERMISSIONS = 07777 };
static unsigned by_path(const char *path) {
  struct stat there;
  return stat(path, &there) == 0 ? there.st_mode & PERMISSIONS : PERMISSIONS;
}
static unsigned by_descriptor(int fd) {
  struct stat there;
  return fstat(fd, &there) == 0 ? there.st_mode & PERMISSIONS : PERMISSIONS;
}
static void show(const char *what, const char *answer) {
  printf("%s %s: %04o by its path, %04o by its descriptor\n", what, answer, by_path(slave_name), by_descriptor(slave));
}
/* Whoever made it owns it, and others can only write there, as a member of its group. */
static void new_one(void) {
  struct stat there;
  /* The second one, whose number isn't 0. */
  open_pair();
  open_pair();
  stat(slave_name, &there);
  printf("%04o, mine %d", there.st_mode & PERMISSIONS, there.st_uid == getuid());
  int number = atoi(slave_name + strlen("/dev/pts/"));
  printf(", its number is in its name %d\n", major(there.st_rdev) == 136 && (int)minor(there.st_rdev) == number);
}
static void group(void) {
  struct stat there;
  open_pair();
  stat(slave_name, &there);
  printf("group %d\n", (int)there.st_gid);
}
static void device_groups(void) {
  struct stat there;
  static const char *const paths[] = {"/dev/ptmx", "/dev/tty"};
  for (int at = 0; at < 2; at++) printf("%s: group %d\n", paths[at], stat(paths[at], &there) == 0 ? (int)there.st_gid : -1);
}
static void changed(void) {
  open_pair();
  show("chmod 600", did(chmod(slave_name, 0600)));
  show("fchmod 640", did(fchmod(slave, 0640)));
  int other = another_slave(O_RDWR);
  printf("another open sees %04o\n", by_descriptor(other));
  show("with the bits of a file", did(chmod(slave_name, S_IFREG | 0622)));
}
/* The mode decides who may open it, also for its owner, and not what is open already. */
static void closed(void) {
  open_pair();
  chmod(slave_name, 0);
  printf("0000: open %s", did(open(slave_name, O_RDWR | O_NOCTTY)));
  printf(", write to the open one %s\n", put(slave, "x"));
  chmod(slave_name, 0400);
  printf("0400: open to read %s", did(open(slave_name, O_RDONLY | O_NOCTTY)));
  printf(", to write %s\n", did(open(slave_name, O_WRONLY | O_NOCTTY)));
  chmod(slave_name, 0200);
  printf("0200: open to read %s", did(open(slave_name, O_RDONLY | O_NOCTTY)));
  printf(", to write %s\n", did(open(slave_name, O_WRONLY | O_NOCTTY)));
}
static void dev_tty_there(void) {
  int fd = open("/dev/tty", O_RDWR);
  printf("/dev/tty: chmod refused %d", chmod("/dev/tty", 0600) != 0);
  printf(", fchmod refused %d, %04o\n", fchmod(fd, 0600) != 0, by_path("/dev/tty"));
}
static void dev_tty(void) { in_session(dev_tty_there); }
/* The way to root's own maker of terminals inside the folder is for root alone. */
static void inner_ptmx(void) {
  printf("%04o, open %s\n", by_path("/dev/pts/ptmx"), did(open("/dev/pts/ptmx", O_RDWR | O_NOCTTY)));
}

int main(int count, char **args) {
  static const struct scene scenes[] = {
      {"new", new_one}, {"group", group}, {"device-groups", device_groups}, {"changed", changed}, {"closed", closed}, {"dev-tty", dev_tty}, {"inner-ptmx", inner_ptmx}, {0},
  };
  return play(count, args, scenes);
}
