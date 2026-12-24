/* What an open action of `posix_spawn` does with its flags. */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;
static char *self;
/* Above all descriptors that are open already. */
enum { FD = 20 };

static const char *error_name(int error) {
  switch (error) {
    case 0: return "ok";
    case EBADF: return "EBADF";
    case EEXIST: return "EEXIST";
    case ELOOP: return "ELOOP";
    case ENOENT: return "ENOENT";
    case ENOTDIR: return "ENOTDIR";
    default: return strerror(error);
  }
}

/* The child: what it got, and what it can do with it. */
static int look(int fd) {
  char bytes[8] = {0};
  int flags = fcntl(fd, F_GETFL);
  if (flags < 0) return printf("closed\n"), 0;
  printf("%s%s%s", flags & O_PATH ? "path only, " : "", flags & O_APPEND ? "append, " : "", flags & O_NONBLOCK ? "nonblock, " : "");
  ssize_t n = read(fd, bytes, sizeof bytes - 1);
  printf("read %s, ", n < 0 ? error_name(errno) : bytes);
  printf("write %s\n", error_name(write(fd, "new", 3) < 0 ? errno : 0));
  return 0;
}
static void opens(const char *what, int fd, const char *path, int flags, mode_t mode) {
  posix_spawn_file_actions_t actions;
  char number[8];
  char *args[] = {self, number, NULL};
  pid_t child;
  snprintf(number, sizeof number, "%d", fd);
  posix_spawn_file_actions_init(&actions);
  posix_spawn_file_actions_addopen(&actions, fd, path, flags, mode);
  printf("%s: ", what);
  fflush(stdout);
  int error = posix_spawn(&child, self, &actions, NULL, args, environ);
  if (error == 0) waitpid(child, NULL, 0);
  else printf("%s\n", error_name(error));
  posix_spawn_file_actions_destroy(&actions);
}
static void put(const char *path, const char *text) {
  int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0644);
  if (fd < 0 || write(fd, text, strlen(text)) < 0) exit(1);
  close(fd);
}
static void has(const char *path) {
  char text[16] = {0};
  int fd = open(path, O_RDONLY);
  if (fd >= 0 && read(fd, text, sizeof text - 1) >= 0) printf("%s has [%s]\n", path, text);
  else printf("%s: %s\n", path, error_name(errno));
  if (fd >= 0) close(fd);
}

int main(int count, char **args) {
  if (count > 1) return look(atoi(args[1]));
  static char path[4096];
  if (args[0][0] == '/') self = args[0];
  else if (readlink("/proc/self/exe", path, sizeof path - 1) > 0) self = path;
  else return 1;
  struct stat about;
  put("file", "old");
  symlink("file", "link");
  mkfifo("fifo", 0600);
  umask(027);

  opens("only to read", FD, "file", O_RDONLY, 0);
  /* This is `O_RDONLY` of Linux, which code for it writes. */
  opens("without an access mode", FD, "file", 0, 0);
  opens("at the end", FD, "file", O_WRONLY | O_APPEND, 0);
  has("file");
  opens("through a link", FD, "link", O_RDONLY | O_NOFOLLOW, 0);
  opens("a FIFO without waiting", FD, "fifo", O_RDONLY | O_NONBLOCK, 0);
  opens("only the path", FD, "file", O_PATH | O_TRUNC | O_CREAT | O_RDWR | O_APPEND | O_NONBLOCK, 0644);
  opens("only the link", FD, "link", O_PATH | O_NOFOLLOW, 0);
  has("file");
  opens("only the path of nothing", FD, "made", O_PATH | O_CREAT, 0644);
  has("made");
  opens("a folder", FD, "file", O_RDONLY | O_DIRECTORY, 0);
  opens("a new one", FD, "file", O_WRONLY | O_CREAT | O_EXCL, 0644);
  opens("another new one", FD, "made", O_WRONLY | O_CREAT | O_EXCL, 0666);
  if (stat("made", &about) == 0) printf("made with %o\n", about.st_mode & 07777);

  /* The flag stays with the number that the file got at first, as on Linux. */
  opens("close-on-exec at another number", FD, "file", O_RDONLY | O_CLOEXEC, 0);
  int first = open("file", O_RDONLY);
  close(first);
  opens("close-on-exec at the first free number", first, "file", O_RDONLY | O_CLOEXEC, 0);
  return 0;
}
