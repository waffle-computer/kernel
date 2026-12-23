/* Descriptors of O_PATH: they name a file and open nothing. */
#include "common.h"
#include <dirent.h>
#include <signal.h>
#include <spawn.h>

extern char **environ;
static const char *name_of(int fd) {
  static char name[32];
  snprintf(name, sizeof name, "/dev/fd/%d", fd);
  return name;
}
static int path_only(const char *name, int more) { return need(open(name, O_PATH | more), name); }

/* `access` asks the file that the descriptor names. */
static void access_by_name(void) {
  make("plain", "plain");
  make("locked", "locked");
  need(chmod("locked", 0), "chmod");
  need(mkdir("folder", 0700), "folder");
  int plain = path_only("plain", 0), locked = path_only("locked", 0), folder = path_only("folder", O_DIRECTORY);
  say("a file, for reading", access(name_of(plain), R_OK));
  say("a file, for running", access(name_of(plain), X_OK));
  say("a locked file, whether it is there", access(name_of(locked), F_OK));
  say("a locked file, for reading", access(name_of(locked), R_OK));
  need(chmod("folder", 0), "chmod");
  say("a locked folder, whether it is there", access(name_of(folder), F_OK));
  say("a locked folder, for searching", access(name_of(folder), X_OK));
  need(chmod("folder", 0400), "chmod");
  say("a folder without search, for reading", access(name_of(folder), R_OK));
  say("the same, for searching", access(name_of(folder), X_OK));
  need(chmod("folder", 0700), "chmod");
}
static void open_by_name(void) {
  make("plain", "plain");
  int plain = path_only("plain", 0);
  int fd = open(name_of(plain), O_RDONLY);
  printf("open: %s\n", said(fd));
  if (fd >= 0) printf("it has: %s\n", rest_of(fd));
  need(chmod("plain", 0), "chmod");
  say("open of a locked one", open(name_of(plain), O_RDONLY));
}

/* What the program that was started finds. */
static void started_with(void) {
  struct stat about;
  int file = 20, link = 21, folder = 22;
  char target[16] = {0}, byte;
  printf("a file: path only %d, ", (fcntl(file, F_GETFL) & O_PATH) != 0);
  printf("nonblock %d, read %s\n", (fcntl(file, F_GETFL) & O_NONBLOCK) != 0, said(read(file, &byte, 1)));
  fstat(link, &about);
  printf("a link that isn't followed: a link %d, ", S_ISLNK(about.st_mode));
  readlinkat(link, "", target, sizeof target - 1);
  printf("to %s\n", target);
  int inner = openat(folder, "inner", O_RDONLY);
  printf("a file in the folder: %s\n", inner < 0 ? error_name(errno) : rest_of(inner));
}
static void spawned(void) {
  make("plain", "plain");
  need(mkdir("folder", 0755), "folder");
  make("folder/inner", "inner");
  need(symlink("plain", "link"), "link");
  posix_spawn_file_actions_t actions;
  posix_spawn_file_actions_init(&actions);
  posix_spawn_file_actions_addopen(&actions, 20, "plain", O_PATH | O_TRUNC | O_CREAT | O_NONBLOCK, 0644);
  posix_spawn_file_actions_addopen(&actions, 21, "link", O_PATH | O_NOFOLLOW, 0);
  posix_spawn_file_actions_addopen(&actions, 22, "folder", O_PATH | O_DIRECTORY, 0);
  char *args[] = {"path-only", "started-with", NULL};
  pid_t child;
  started(posix_spawn(&child, "/tests/descriptors/path-only", &actions, NULL, args, environ));
  printf("%s\n", news_of(child, 0));
  printf("the file has: %s\n", text_of("plain"));
  posix_spawn_file_actions_init(&actions);
  posix_spawn_file_actions_addopen(&actions, 20, "missing", O_PATH | O_CREAT, 0644);
  args[1] = "nothing";
  int error = posix_spawn(&child, "/tests/descriptors/path-only", &actions, NULL, args, environ);
  if (error == 0) news_of(child, 0);
  printf("O_CREAT makes nothing: %s, ", error ? error_name(error) : "ok");
  printf("%s\n", said(access("missing", F_OK)));
  posix_spawn_file_actions_init(&actions);
  posix_spawn_file_actions_addopen(&actions, 20, "plain", O_PATH | O_DIRECTORY, 0);
  error = posix_spawn(&child, "/tests/descriptors/path-only", &actions, NULL, args, environ);
  if (error == 0) news_of(child, 0);
  printf("O_DIRECTORY for a file: %s\n", error ? error_name(error) : "ok");
}
static void inherited(void) {
  need(mkdir("folder", 0755), "folder");
  make("folder/inner", "inner");
  need(symlink("target", "link"), "link");
  int folder = path_only("folder", O_DIRECTORY), link = path_only("link", O_NOFOLLOW);
  pid_t child = checked(fork());
  if (child == 0) {
    char target[16] = {0};
    int inner = openat(folder, "inner", O_RDONLY);
    printf("a child opens in the folder: %s\n", inner < 0 ? error_name(errno) : rest_of(inner));
    say("and makes a file there", openat(folder, "new", O_WRONLY | O_CREAT, 0644));
    say("the link", readlinkat(link, "", target, sizeof target - 1));
    printf("it leads to %s\n", target);
    /* One C library refuses here, and the other at the first name. */
    errno = 0;
    DIR *list = fdopendir(folder);
    if (list) readdir(list);
    printf("a list of the folder: %s\n", errno ? error_name(errno) : "ok");
    _exit(0);
  }
  printf("%s\n", news_of(child, 0));
  say("the parent still has it", faccessat(folder, "new", F_OK, 0));
}

static void nothing(void) {}

static const struct scene SCENES[] = {
    {"access", access_by_name}, {"open", open_by_name}, {"spawned", spawned},
    {"started-with", started_with}, {"inherited", inherited}, {"nothing", nothing},
};
int main(int argc, char **argv) { return PLAY(SCENES, argv[1]); }
