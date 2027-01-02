// Times system calls from the inside. Usage: costs CALL COUNT BATCHES [FILE], costs wild, or costs quit, which is the child of the last call. Prints the milliseconds of one call, a line per batch.
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

extern char **environ;
static char *buffer;
static const char *file = "/usr/bin/cat";
static int ends[2], back[2];

static double now(void) {
  struct timespec time;
  clock_gettime(CLOCK_MONOTONIC, &time);
  return time.tv_sec * 1e3 + time.tv_nsec / 1e6;
}
static void need(int right, const char *what) {
  if (right) return;
  fprintf(stderr, "%s: %s\n", what, strerror(errno));
  exit(1);
}
static void one_stat(void) {
  struct stat info;
  need(stat(file, &info) == 0 && info.st_size > 0, "stat");
}
static void one_open(void) {
  int fd = open(file, O_RDONLY);
  need(fd >= 0 && close(fd) == 0, "open");
}
static int input;
static void read_bytes(size_t bytes) { need(pread(input, buffer, bytes, 0) == (ssize_t)bytes, "read"); }
static void read_small(void) { read_bytes(4096); }
static void read_large(void) { read_bytes(65536); }
static void read_huge(void) { read_bytes(1 << 20); }
enum { MOST = 16 << 20 };
static int output;
// Over the same bytes each time.
static void write_bytes(size_t bytes) { need(pwrite(output, buffer, bytes, 0) == (ssize_t)bytes, "write"); }
static void write_large(void) { write_bytes(65536); }
static void write_huge(void) { write_bytes(1 << 20); }
static void write_most(void) { write_bytes(MOST); }
// A byte into a pipe of its own and out again. Nobody has to be woken.
static void one_pipe(void) {
  char byte = 'x';
  need(write(ends[1], &byte, 1) == 1 && read(ends[0], &byte, 1) == 1, "pipe");
}
// A byte to a child that sends it back, so both have to be woken.
static void round_trip(void) {
  char byte = 'x';
  need(write(ends[1], &byte, 1) == 1 && read(back[0], &byte, 1) == 1, "round trip");
}
// The same over a socket.
static void talk(void) {
  char byte = 'x';
  need(send(ends[1], &byte, 1, 0) == 1 && recv(ends[1], &byte, 1, 0) == 1, "talk");
}
static void one_child(void) {
  char *arguments[] = {"costs", "quit", NULL};
  int status;
  pid_t pid;
  int error = posix_spawnp(&pid, "costs", NULL, NULL, arguments, environ);
  if (error) errno = error;
  need(!error && waitpid(pid, &status, 0) == pid && status == 0, "child");
}
static void one_pid(void) { need(getppid() >= 0, "getppid"); }

static pid_t start_other(const char *self, const char *does) {
  posix_spawn_file_actions_t actions;
  posix_spawn_file_actions_init(&actions);
  posix_spawn_file_actions_adddup2(&actions, ends[0], 0);
  posix_spawn_file_actions_adddup2(&actions, back[1], 1);
  for (int i = 0; i < 2; i++) {
    posix_spawn_file_actions_addclose(&actions, ends[i]);
    posix_spawn_file_actions_addclose(&actions, back[i]);
  }
  char *arguments[] = {(char *)self, (char *)does, "0", "0", NULL};
  pid_t pid;
  int error = posix_spawnp(&pid, self, &actions, NULL, arguments, environ);
  if (error) errno = error;
  need(!error, does);
  return pid;
}
static int echo(void) {
  char byte;
  while (read(0, &byte, 1) == 1) need(write(1, &byte, 1) == 1, "write");
  return 0;
}
static int answer(void) {
  char byte;
  while (recv(0, &byte, 1, 0) == 1) need(send(0, &byte, 1, 0) == 1, "send");
  return 0;
}

static const struct { const char *name; void (*call)(void); } CALLS[] = {
  {"pid", one_pid}, {"stat", one_stat}, {"open", one_open}, {"read4k", read_small}, {"read64k", read_large}, {"read1m", read_huge},
  {"write64k", write_large}, {"write1m", write_huge}, {"write16m", write_most},
  {"pipe", one_pipe}, {"round", round_trip}, {"talk", talk}, {"child", one_child},
};
// Reads the last byte of a 4 GiB address space, which no program has.
static int wild(void) { return *(volatile char *)0xffffffff; }

int main(int count, char **arguments) {
  if (count == 2 && strcmp(arguments[1], "wild") == 0) return wild();
  if (count == 2 && strcmp(arguments[1], "quit") == 0) return 0;
  if (count < 4) return 2;
  if (strcmp(arguments[1], "echo") == 0) return echo();
  if (strcmp(arguments[1], "answer") == 0) return answer();
  int times = atoi(arguments[2]), batches = atoi(arguments[3]);
  if (count > 4) file = arguments[4];
  for (size_t i = 0; i < sizeof CALLS / sizeof *CALLS; i++) {
    if (strcmp(CALLS[i].name, arguments[1])) continue;
    void (*call)(void) = CALLS[i].call;
    need((call == talk ? socketpair(AF_UNIX, SOCK_STREAM, 0, ends) : pipe(ends)) == 0 && pipe(back) == 0, "ends");
    if (strncmp(arguments[1], "read", 4) == 0) need((input = open(file, O_RDONLY)) >= 0 && (buffer = malloc(1 << 20)), file);
    if (strncmp(arguments[1], "write", 5) == 0) need((output = open("written", O_WRONLY | O_CREAT, 0644)) >= 0 && (buffer = calloc(MOST, 1)), "written");
    pid_t child = 0;
    if (call == round_trip) child = start_other(arguments[0], "echo");
    if (call == talk) child = start_other(arguments[0], "answer");
    for (int batch = 0; batch < batches; batch++) {
      double from = now();
      for (int n = 0; n < times; n++) call();
      printf("%.6f\n", (now() - from) / times);
    }
    if (child) kill(child, SIGKILL);
    return 0;
  }
  return 2;
}
