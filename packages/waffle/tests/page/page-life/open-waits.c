/*
 * Opens `text` in /late, whose file has not come yet, and something happens to the directory meanwhile.
 *   open-waits plain    opens it by its whole path
 *   open-waits stat     only asks how long it is
 *   open-waits chmod    lets nobody write to it
 *   open-waits spawn    starts `cat` with posix_spawn, and the file as its input
 *   open-waits chdir    a thread opens it from the working directory, and the first thread leaves that one
 *   open-waits reuse    the same through a descriptor, whose number the first thread gives to another directory
 *   open-waits closes   the handler closes the descriptor, and the call is started again
 * The first thread waits until /tmp/go is there. A handler for some signals says that it ran. It has SA_RESTART, unless
 * the word `once` comes after the way.
 */
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

#define LOOK_US 5000
#define MOST 64

static int directory = AT_FDCWD;
static const char *name = "text";
static int closes;

static void say(const char *text) { (void)!write(STDOUT_FILENO, text, strlen(text)); }
static void handler(int signal) {
  (void)signal;
  if (closes) close(directory);
  say("handled\n");
}
static void say_why(void) {
  say(errno == EBADF ? "EBADF\n" : errno == EINTR ? "EINTR\n" : errno == ENOENT ? "ENOENT\n" : "failed\n");
}
static void *reader(void *unused) {
  char text[MOST] = "";
  int fd = openat(directory, name, O_RDONLY);
  if (fd < 0) {
    say_why();
    return unused;
  }
  if (read(fd, text, MOST - 1) < 0) say("cannot read\n");
  say(text);
  close(fd);
  return unused;
}
static int looks(const char *path) {
  struct stat found;
  if (stat(path, &found)) {
    say_why();
    return 0;
  }
  printf("%d bytes\n", (int)found.st_size);
  return 0;
}
static int protects(const char *path) {
  if (chmod(path, 0444)) say_why();
  else say("protected\n");
  return 0;
}
static int spawns(const char *path) {
  char *const words[] = {"cat", NULL}, *const none[] = {NULL};
  posix_spawn_file_actions_t acts;
  pid_t child;
  if (posix_spawn_file_actions_init(&acts) || posix_spawn_file_actions_addopen(&acts, STDIN_FILENO, path, O_RDONLY, 0)) return 1;
  errno = posix_spawn(&child, "/usr/bin/cat", &acts, NULL, words, none);
  if (errno) say_why();
  while (wait(NULL) > 0 || errno == EINTR) {}
  say(errno == ECHILD ? "no child\n" : "failed\n");
  return 0;
}
static int handles(int flags) {
  const int signals[] = {SIGUSR1, SIGINT, SIGCHLD, SIGALRM};
  struct sigaction act = {.sa_handler = handler, .sa_flags = flags};
  for (size_t i = 0; i < sizeof signals / sizeof *signals; i++)
    if (sigaction(signals[i], &act, NULL)) return -1;
  return 0;
}
static void wait_for_page(void) {
  while (access("/tmp/go", F_OK) != 0) usleep(LOOK_US);
}
static int with_thread(int reuses) {
  pthread_t thread;
  if (pthread_create(&thread, NULL, reader, NULL)) return 1;
  wait_for_page();
  if (reuses) {
    int number = directory;
    if (close(number) || open("/tmp", O_RDONLY | O_DIRECTORY) != number) return 2;
  } else if (chdir("/tmp")) {
    return 3;
  }
  say("moved\n");
  return pthread_join(thread, NULL);
}
int main(int argc, char **argv) {
  const char *way = argc > 1 ? argv[1] : "";
  if (handles(argc > 2 && strcmp(argv[2], "once") == 0 ? 0 : SA_RESTART)) return 1;
  if (strcmp(way, "stat") == 0) return looks("/late/text");
  if (strcmp(way, "chmod") == 0) return protects("/late/text");
  if (strcmp(way, "spawn") == 0) return spawns("/late/text");
  if (strcmp(way, "plain") == 0) {
    name = "/late/text";
    reader(NULL);
    return 0;
  }
  if (strcmp(way, "chdir") == 0) return chdir("/late") ? 1 : with_thread(0);
  directory = open("/late", O_RDONLY | O_DIRECTORY);
  if (directory < 0) return 1;
  if (strcmp(way, "reuse") == 0) return with_thread(1);
  closes = 1;
  reader(NULL);
  return 0;
}
