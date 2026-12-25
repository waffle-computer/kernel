/* The names of terminals, and what the ways of opening them mean. */
#include "common.h"
#include <dirent.h>
#include <sys/stat.h>
#include <sys/sysmacros.h>
#ifndef TIOCGPTPEER
#define TIOCGPTPEER 0x5441
#endif

static pid_t copy(void) { return fork(); }

static const char *opened(const char *path, int flags) {
  int fd = open(path, flags | O_NOCTTY, 0600);
  const char *answer = did(fd);
  if (fd >= 0) close(fd);
  return answer;
}

static void without(void) {
  setsid();
  struct stat there;
  printf("open %s", opened("/dev/tty", O_RDWR));
  printf(", stat %s", did(stat("/dev/tty", &there)));
  printf(", a device %d, %d:%d\n", S_ISCHR(there.st_mode), (int)major(there.st_rdev),
         (int)minor(there.st_rdev));
}
static void no_terminal(void) {
  struct job job = start(without, SAME_GROUP);
  puts(end_of(job));
}
static void dev_tty_there(void) {
  int fd = open("/dev/tty", O_RDWR);
  printf("open %s, isatty %d\n", did(fd), isatty(fd));
  put(fd, "out");
  put(master, "in\n");
  printf("%s", exactly(master, 3));
  printf(", %s\n", got(fd));
  printf("tcgetpgrp %d\n", tcgetpgrp(fd) == getpid());
}
static void dev_tty(void) {
  /* Another one, so that the terminal of the session isn't the first. */
  open_pair();
  in_session(dev_tty_there);
}
static void number_there(void) {
  struct stat path, descriptor;
  int fd = open("/dev/tty", O_RDWR);
  stat("/dev/tty", &path);
  fstat(fd, &descriptor);
  printf("path and descriptor agree: %d", path.st_rdev == descriptor.st_rdev && path.st_mode == descriptor.st_mode && path.st_ino == descriptor.st_ino);
  printf(", %d:%d\n", (int)major(descriptor.st_rdev), (int)minor(descriptor.st_rdev));
}
static void number_of_tty(void) { in_session(number_there); }

/* `/dev/ptmx` hands the other end out locked. */
static void locked(void) {
  int fd = posix_openpt(O_RDWR | O_NOCTTY), is_locked = -1;
  ioctl(fd, TIOCGPTLCK, &is_locked);
  const char *name = strdup(ptsname(fd));
  printf("locked %d, open %s", is_locked, opened(name, O_RDWR));
  printf(", TIOCGPTPEER %s\n", did(ioctl(fd, TIOCGPTPEER, O_RDWR | O_NOCTTY)));
  int no = 0;
  ioctl(fd, TIOCSPTLCK, &no);
  ioctl(fd, TIOCGPTLCK, &is_locked);
  printf("locked %d, open %s\n", is_locked, opened(name, O_RDWR));
  int end = open(name, O_RDWR | O_NOCTTY), number;
  printf("asked of the other end: TIOCGPTN %s", did(ioctl(end, TIOCGPTN, &number)));
  printf(", TIOCSPTLCK %s\n", did(ioctl(end, TIOCSPTLCK, &no)));
}

static void names(void) {
  open_pair();
  char slashed[40], directory[40];
  snprintf(slashed, sizeof slashed, "%s/", slave_name);
  snprintf(directory, sizeof directory, "%s/x", slave_name);
  symlink(slave_name, "link");
  printf("a link %s", opened("link", O_RDWR));
  printf(", O_NOFOLLOW %s\n", opened("link", O_RDWR | O_NOFOLLOW));
  int dev = open("/dev", O_RDONLY | O_DIRECTORY);
  int fd = openat(dev, slave_name + strlen("/dev/"), O_RDWR | O_NOCTTY);
  printf("from its directory %s\n", did(fd));
  printf("O_CREAT %s", opened(slave_name, O_RDWR | O_CREAT));
  printf(", with O_EXCL %s", opened(slave_name, O_RDWR | O_CREAT | O_EXCL));
  printf(", O_TRUNC %s\n", opened(slave_name, O_RDWR | O_TRUNC));
  printf("O_DIRECTORY %s", opened(slave_name, O_RDONLY | O_DIRECTORY));
  printf(", with a slash %s", opened(slashed, O_RDWR));
  printf(", something in it %s\n", opened(directory, O_RDWR));
  printf("a number that isn't there %s", opened("/dev/pts/9999", O_RDWR));
  printf(", no number %s\n", opened("/dev/pts/x", O_RDWR));
}
static void own_name(void) {
  open_pair();
  const char *name = ttyname(slave);
  if (!name) name = error_name(errno);
  puts(strcmp(name, slave_name) == 0 ? "its name" : name);
}

/* What it was opened for is all it can do, and flags belong to the open file. */
static void directions(void) {
  open_pair();
  put(master, "line\n");
  int in = another_slave(O_RDONLY), out = another_slave(O_WRONLY);
  printf("O_RDONLY: write %s", put(in, "x"));
  printf(", read %s\n", got(in));
  printf("O_WRONLY: read %s", got(out));
  printf(", write %s\n", put(out, "x"));
  int fd = another_slave(O_RDWR | O_APPEND | O_NONBLOCK), same = dup(fd);
  int flags = fcntl(fd, F_GETFL);
  printf("O_APPEND %d, O_NONBLOCK %d", (flags & O_APPEND) != 0, (flags & O_NONBLOCK) != 0);
  fcntl(fd, F_SETFL, flags & ~(O_APPEND | O_NONBLOCK));
  flags = fcntl(same, F_GETFL);
  printf(", taken away, the copy has them: %d %d\n", (flags & O_APPEND) != 0, (flags & O_NONBLOCK) != 0);
  printf("lseek %s\n", did((int)lseek(slave, 0, SEEK_CUR)));
}

/* The master can open the other end without a name, and says how. */
static void peers(void) {
  open_pair();
  static const int ways[] = {O_RDONLY, O_WRONLY, O_RDWR};
  static const char *const names_of[] = {"O_RDONLY", "O_WRONLY", "O_RDWR"};
  for (int at = 0; at < 3; at++) {
    int fd = ioctl(master, TIOCGPTPEER, ways[at] | O_NOCTTY);
    printf("TIOCGPTPEER %s: %s, flags as asked %d", names_of[at], did(fd), (fcntl(fd, F_GETFL) & O_ACCMODE) == ways[at]);
    printf(", write %s\n", put(fd, "x"));
  }
}

/* The name goes with the master, whether somebody still has the other end open or not, and also from one that is locked. */
static void gone(void) {
  open_pair();
  int yes = 1;
  ioctl(master, TIOCSPTLCK, &yes);
  printf("locked again: open %s", opened(slave_name, O_RDWR));
  close(master);
  master = -1;
  printf(", without its master %s", opened(slave_name, O_RDWR));
  close(slave);
  slave = -1;
  printf(", with nobody at all %s\n", opened(slave_name, O_RDWR));
}

/* A name is in the folder as long as its terminal is there. */
static int is_listed(void) {
  int found = 0;
  DIR *folder = opendir("/dev/pts");
  for (struct dirent *entry; folder && (entry = readdir(folder));) found |= strcmp(entry->d_name, slave_name + strlen("/dev/pts/")) == 0;
  if (folder) closedir(folder);
  return found;
}
static void listed(void) {
  struct stat path, descriptor;
  open_pair();
  printf("listed %d", is_listed());
  stat(slave_name, &path);
  fstat(slave, &descriptor);
  printf(", a device %d, 136 %d", S_ISCHR(path.st_mode), major(path.st_rdev) == 136);
  printf(", path and descriptor agree %d\n", path.st_rdev == descriptor.st_rdev && path.st_ino == descriptor.st_ino && path.st_mode == descriptor.st_mode);
  close(master);
  master = -1;
  printf("without its master: listed %d, stat %s\n", is_listed(), did(stat(slave_name, &path)));
}

int main(int count, char **args) {
  static const struct scene scenes[] = {
      {"no-terminal", no_terminal}, {"dev-tty", dev_tty}, {"dev-tty-number", number_of_tty}, {"locked", locked}, {"names", names}, {"ttyname", own_name}, {"directions", directions}, {"peers", peers}, {"gone", gone}, {"listed", listed}, {0},
  };
  return play(count, args, scenes);
}
