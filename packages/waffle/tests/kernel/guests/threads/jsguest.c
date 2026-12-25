// The C half of a small program that runs JavaScript in its Worker's realm, as Bun does with the browser's engine. The
// script gets at files, pipes and children through the functions that are exported here.
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/timerfd.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

extern char **environ;
__attribute__((import_module("js"), import_name("run"))) extern int run_script(const char *text, size_t length);
#define OFFER(name) __attribute__((export_name(#name)))

// Room for the arguments of one call. The next calls use other parts of it.
static char room[1 << 20];
static size_t used;
OFFER(js_room) void *js_room(size_t bytes) {
  if (used + bytes > sizeof room) used = 0;
  void *at = room + used;
  used += (bytes + 7) & ~7u;
  return at;
}
OFFER(js_open) int js_open(const char *path, int flags) { return open(path, flags); }
OFFER(js_read) int js_read(int fd, void *to, size_t bytes) { return read(fd, to, bytes); }
OFFER(js_write) int js_write(int fd, const void *from, size_t bytes) { return write(fd, from, bytes); }
OFFER(js_close) int js_close(int fd) { return close(fd); }
OFFER(js_ready) int js_ready(int fd) {
  struct pollfd entry = {.fd = fd, .events = POLLIN};
  return poll(&entry, 1, 0);
}
// Runs a shell command with its output in a pipe, whose other end goes to `out`.
OFFER(js_spawn) int js_spawn(char *command, int *out) {
  int ends[2];
  pid_t pid;
  if (pipe(ends)) return -1;
  char *arguments[] = {"sh", "-c", command, NULL};
  posix_spawn_file_actions_t actions;
  posix_spawn_file_actions_init(&actions);
  posix_spawn_file_actions_adddup2(&actions, ends[1], 1);
  posix_spawn_file_actions_addclose(&actions, ends[0]);
  posix_spawn_file_actions_addclose(&actions, ends[1]);
  int error = posix_spawnp(&pid, "sh", &actions, NULL, arguments, environ);
  posix_spawn_file_actions_destroy(&actions);
  close(ends[1]);
  if (error) {
    close(ends[0]);
    errno = error;
    return -1;
  }
  *out = ends[0];
  return pid;
}
OFFER(js_now) double js_now(void) {
  struct timespec now;
  clock_gettime(CLOCK_MONOTONIC, &now);
  return now.tv_sec * 1e3 + now.tv_nsec / 1e6;
}
OFFER(js_timer) int js_timer(int ms) {
  struct itimerspec due = {.it_value = {ms / 1000, ms % 1000 * 1000000}};
  int fd = timerfd_create(CLOCK_MONOTONIC, TFD_CLOEXEC);
  return timerfd_settime(fd, 0, &due, NULL) ? -1 : fd;
}
OFFER(js_kill) int js_kill(int pid, int signal) { return kill(pid, signal); }
OFFER(js_wait) int js_wait(int pid) {
  int status = 0;
  if (waitpid(pid, &status, 0) != pid) return -1;
  return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
}

int main(int count, char **arguments) {
  struct stat info;
  if (count < 2) return 2;
  if (strcmp(arguments[1], "-e") == 0) return count > 2 ? run_script(arguments[2], strlen(arguments[2])) : 2;
  int fd = open(arguments[1], O_RDONLY);
  if (fd < 0 || fstat(fd, &info)) {
    perror(arguments[1]);
    return 1;
  }
  char *text = malloc(info.st_size);
  ssize_t length = read(fd, text, info.st_size);
  close(fd);
  return run_script(text, length);
}
