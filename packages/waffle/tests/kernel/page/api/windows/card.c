/* Does with the graphics card what its arguments say, one after the other, and prints what came of each. */
#include "../../../../fixtures/gpu/gpu_encode.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

#define GPU_IMPORT(name) __attribute__((import_module("runtime_gpu"), import_name(name)))
GPU_IMPORT("open") extern int32_t gpu_open(uint32_t, void *);
GPU_IMPORT("append") extern int32_t gpu_append(uint32_t, const void *, uint32_t);
GPU_IMPORT("completions") extern int32_t gpu_completions(uint32_t, void *, uint32_t, int64_t, void *);
GPU_IMPORT("payload") extern int32_t gpu_payload(uint32_t, const void *, void *, uint32_t);
GPU_IMPORT("close") extern int32_t gpu_close(uint32_t);

enum { NOBODYS = 77, FAR = 0x7ffffff0, MANY = 20000 };
#define SOON_NS 1000000

/* A whole record of a kind that nobody knows. */
static const uint32_t UNKNOWN[2] = {0x7fff, 8};

static uint32_t connection;
static uint32_t token;
static uint8_t replies[8192];
static uint8_t commands[4096];

static int32_t ask(uint32_t id) {
  WaffleGpuWriter writer = {commands, sizeof(commands), 0, 0};
  gpu_adapter(&writer, ++token);
  return gpu_append(id, commands, (uint32_t)writer.offset);
}
/* The bytes that came, or why there are none. */
static int32_t read_replies(int64_t ns) {
  uint32_t length = 0;
  int32_t status = gpu_completions(connection, replies, sizeof(replies), ns, &length);
  return status ? status : (int32_t)length;
}
/* 0 once the last question has its answer. */
static int32_t answered(void) {
  for (;;) {
    int32_t length = read_replies(-1);
    if (length < 0) return length;
    for (int32_t at = 0; at < length; at += (int32_t)gpu_read_u32(replies + at + 4))
      if (gpu_read_u32(replies + at + 8) == token) return 0;
  }
}
/* More than the ring holds, so that it has to wait for room. */
static int32_t ask_often(void) {
  for (int i = 0; i < MANY; i++) {
    int32_t status = ask(connection);
    if (status) return status;
    if (i % 32 == 31 && (status = answered())) return status;
  }
  return 0;
}
static int32_t open_card(void) {
  return gpu_open(0, &connection);
}
static int32_t step(const char *what) {
  if (!strcmp(what, "open")) return open_card();
  if (!strcmp(what, "ask")) { int32_t status = ask(connection); return status ? status : answered(); }
  if (!strcmp(what, "often")) return ask_often();
  if (!strcmp(what, "wait")) return read_replies(-1);
  if (!strcmp(what, "poll")) return read_replies(SOON_NS);
  if (!strcmp(what, "close")) return gpu_close(connection);
  if (!strcmp(what, "nobodys")) return ask(NOBODYS);
  if (!strcmp(what, "far")) return gpu_append(connection, (const void *)FAR, 64);
  if (!strcmp(what, "flags")) return gpu_open(1, &connection);
  if (!strcmp(what, "id")) return (int32_t)connection;
  if (!strcmp(what, "bad")) return gpu_append(connection, UNKNOWN, sizeof(UNKNOWN));
  exit(2);
}
int main(int argc, char **argv) {
  setvbuf(stdout, NULL, _IOLBF, 0);
  for (int i = 1; i < argc; i++) {
    if (!strcmp(argv[i], "exec")) {
      argv[i] = argv[0];
      execv("/usr/bin/card", argv + i);
      return 1;
    }
    if (!strcmp(argv[i], "fork")) {
      int status = 0;
      pid_t child = fork();
      if (child == 0) { puts("child"); continue; }
      waitpid(child, &status, 0);
      return WEXITSTATUS(status);
    }
    printf("%s %d\n", argv[i], step(argv[i]));
  }
  return 0;
}
