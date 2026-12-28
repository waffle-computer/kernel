// A build-time code generator in miniature, like Blender's datatoc: read INPUT (`-` for standard
// input), transform it on a second thread, write a C source OUTPUT. Relative paths resolve against
// the working directory.
// Each failure has its own exit status so the command runner's callers can tell them apart.
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/epoll.h>
#include <sys/ioctl.h>
#include <sys/select.h>
#include <unistd.h>

enum status {
  STATUS_OK = 0,
  STATUS_USAGE = 2,
  STATUS_INPUT = 3,
  STATUS_THREAD = 4,
  STATUS_OUTPUT = 5,
};

struct job {
  char *bytes;
  size_t length;
  pthread_t worker;
};

static char buffer[4096];

static void *uppercase(void *argument) {
  struct job *job = argument;
  job->worker = pthread_self();
  for (size_t i = 0; i < job->length; i++)
    job->bytes[i] = (char)toupper((unsigned char)job->bytes[i]);
  return NULL;
}

static int write_source(const char *path, const struct job *job) {
  FILE *output = fopen(path, "wb");
  if (!output) return 0;
  fprintf(output, "static const char generated[] = \"");
  for (size_t i = 0; i < job->length; i++) {
    if (job->bytes[i] == '\n') fputs("\\n", output);
    else fputc(job->bytes[i], output);
  }
  fprintf(output, "\";\n");
  return fclose(output) == 0;
}

static int wait_for_input(const char *method) {
  if (!strcmp(method, "--epoll")) {
    int ep = epoll_create1(0);
    struct epoll_event event = {.events = EPOLLIN};
    if (ep < 0) return -1;
    int ready = epoll_ctl(ep, EPOLL_CTL_ADD, STDIN_FILENO, &event);
    if (!ready) ready = epoll_wait(ep, &event, 1, -1);
    close(ep);
    return ready;
  }
  if (!strcmp(method, "--select")) {
    int ready;
    do {
      fd_set reads;
      FD_ZERO(&reads);
      FD_SET(STDIN_FILENO, &reads);
      struct timeval now = {0};
      ready = select(STDIN_FILENO + 1, &reads, NULL, NULL, &now);
    } while (!ready);
    return ready;
  }
  if (!strcmp(method, "--unread")) {
    // Zero unread bytes can mean an open pipe or EOF. Use this check only with data.
    int bytes;
    do {
      if (ioctl(STDIN_FILENO, FIONREAD, &bytes)) return -1;
    } while (!bytes);
    return bytes;
  }
  if (!strcmp(method, "--poll")) {
    struct pollfd fd = {.fd = STDIN_FILENO, .events = POLLIN};
    int ready;
    do {
      ready = poll(&fd, 1, 0);
    } while (!ready);
    return ready;
  }
  return fcntl(STDIN_FILENO, F_SETFL, O_NONBLOCK) == 0 ? 1 : -1;
}

static int read_input(const char *method) {
  if (wait_for_input(method) < 0) return STATUS_INPUT;
  char byte;
  ssize_t count;
  do {
    count = read(STDIN_FILENO, &byte, 1);
  } while (count < 0 && errno == EAGAIN);
  if (count < 0) return STATUS_INPUT;
  if (count == 0) puts("end");
  else putchar(byte);
  return STATUS_OK;
}

int main(int argc, char **argv) {
  if (argc == 2 && (!strcmp(argv[1], "--poll") || !strcmp(argv[1], "--epoll") ||
                    !strcmp(argv[1], "--select") || !strcmp(argv[1], "--unread") ||
                    !strcmp(argv[1], "--nonblock")))
    return read_input(argv[1]);
  if (argc == 2 && (!strcmp(argv[1], "--stdout") || !strcmp(argv[1], "--stderr"))) {
    FILE *stream = !strcmp(argv[1], "--stdout") ? stdout : stderr;
    uint32_t words[1024];
    for (uint32_t i = 0; i < 1024; i++) {
      for (uint32_t j = 0; j < 1024; j++) words[j] = i * 1024 + j;
      if (fwrite(words, sizeof *words, 1024, stream) != 1024) return STATUS_OUTPUT;
    }
    return STATUS_OK;
  }
  if (argc == 2 && !strcmp(argv[1], "--signal")) {
    raise(SIGTERM);
    return STATUS_USAGE;
  }
  if (argc != 3) {
    fprintf(stderr, "usage: generator INPUT OUTPUT\n");
    return STATUS_USAGE;
  }
  const char *label = getenv("GENERATOR_LABEL");
  if (label) {
    if (getenv("HOST_ONLY")) return STATUS_USAGE;
    printf("%s: %s\n", argv[0], label);
  }
  int piped = strcmp(argv[1], "-") == 0;
  FILE *input = piped ? stdin : fopen(argv[1], "rb");
  if (!input) {
    perror(argv[1]);
    return STATUS_INPUT;
  }
  struct job job = {buffer, fread(buffer, 1, sizeof(buffer), input), 0};
  if (!piped) fclose(input);
  pthread_t thread;
  if (pthread_create(&thread, NULL, uppercase, &job) || pthread_join(thread, NULL) ||
      pthread_equal(job.worker, pthread_self())) {
    fprintf(stderr, "generator: worker thread failed\n");
    return STATUS_THREAD;
  }
  if (!write_source(argv[2], &job)) {
    perror(argv[2]);
    return STATUS_OUTPUT;
  }
  printf("generated %s from %zu bytes on a second thread (pointer size %zu)\n", argv[2],
         job.length, sizeof(void *));
  return STATUS_OK;
}
