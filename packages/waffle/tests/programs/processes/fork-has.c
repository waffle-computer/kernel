/* What a forked process has in common with its parent, and what is its own. */
#include "common.h"
#include <signal.h>

enum { FILE_FD = 5, ALIAS = 8 };
static int to_child[2], to_parent[2];

static void lines_between(void) {
  two_ends(to_child);
  two_ends(to_parent);
  must(dup2(to_child[0], 14), "dup2");
  must(dup2(to_child[1], 15), "dup2");
  must(dup2(to_parent[0], 16), "dup2");
  must(dup2(to_parent[1], 17), "dup2");
  for (int fd = 3; fd < 14; fd++) close(fd);
  to_child[0] = 14, to_child[1] = 15, to_parent[0] = 16, to_parent[1] = 17;
  for (int fd = 14; fd < 18; fd++) fcntl(fd, F_SETFD, FD_CLOEXEC);
}
static const char *flags(int fd) {
  return fcntl(fd, F_GETFD) & FD_CLOEXEC ? "closed by exec" : "kept by exec";
}
static void in_child(void) {
  printf("child: %d %s, %d %s, and 6 is %s\n", FILE_FD, flags(FILE_FD), ALIAS, flags(ALIAS), answer(fcntl(6, F_GETFD)));
  printf("child reads %c\n", hear(ALIAS));
  fcntl(ALIAS, F_SETFL, fcntl(ALIAS, F_GETFL) | O_NONBLOCK);
  tell(to_parent[1], 'r');
  expect(to_child[0], 'c');
  printf("the parent closed %d, child: %s\n", ALIAS, answer(fcntl(ALIAS, F_GETFD)));
  close(FILE_FD);
  printf("child reads %c from the other\n", hear(ALIAS));
  tell(to_parent[1], 'd');
  must(dup2(ALIAS, 7), "dup2");
  char *args[] = {"fork-has", "list", NULL};
  execv(path_of("fork-has"), args);
  _exit(1);
}
static void table(char **args) {
  (void)args;
  close_others();
  write_path("data", "abcdef", 0644);
  lines_between();
  int fd = (int)must(open("data", O_RDONLY), "open");
  must(dup2(fd, FILE_FD), "dup2");
  if (fd != FILE_FD) close(fd);
  must(dup2(FILE_FD, ALIAS), "dup2");
  fcntl(ALIAS, F_SETFD, FD_CLOEXEC);
  pid_t child = checked(fork());
  if (child == 0) in_child();
  expect(to_parent[0], 'r');
  printf("parent reads %c, waits no more: %d\n", hear(FILE_FD), (fcntl(FILE_FD, F_GETFL) & O_NONBLOCK) != 0);
  close(ALIAS);
  tell(to_child[1], 'c');
  expect(to_parent[0], 'd');
  const char *end = end_of(child);
  printf("the child closed %d, parent: %s, reads %c\n", FILE_FD, answer(fcntl(FILE_FD, F_GETFD)), hear(FILE_FD));
  puts(end);
}
static void list(char **args) {
  (void)args;
  printf("after exec:%s\n", open_ones());
}

static const char *where(void) {
  static char path[256];
  return getcwd(path, sizeof path) ? path : error_name(errno);
}
static void place(char **args) {
  (void)args;
  close_others();
  lines_between();
  must(mkdir("old", 0755), "mkdir");
  must(chdir("old"), "chdir");
  umask(027);
  int here = (int)must(open(".", O_RDONLY | O_DIRECTORY), "open");
  must(rename("../old", "../renamed"), "rename");
  pid_t child = checked(fork());
  if (child == 0) {
    printf("child is in %s\n", where());
    tell(to_parent[1], 'r');
    expect(to_child[0], 'g');
    printf("then in %s\n", where());
    int made = openat(here, "made", O_WRONLY | O_CREAT, 0666);
    struct stat about;
    must(stat("made", &about), "stat");
    printf("makes a file: %s, mode %o, its own: %d\n", answer(made), about.st_mode & 0777,
           about.st_uid == getuid() && about.st_gid == getgid());
    umask(0);
    must(chdir("/"), "chdir");
    _exit(0);
  }
  expect(to_parent[0], 'r');
  must(chdir(".."), "chdir");
  must(rename("renamed", "again"), "rename");
  tell(to_child[1], 'g');
  puts(end_of(child));
  printf("parent is in %s, its mask is %o\n", where(), umask(0));
}

int main(int count, char **args) {
  (void)count;
  return play((const struct scene[]){{"table", table}, {"list", list}, {"place", place}, {0}}, args);
}
