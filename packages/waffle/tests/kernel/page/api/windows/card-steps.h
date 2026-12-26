/* What a program can do with the graphics card, by name. Each step answers with a number. */
#pragma once
#include "../../../../fixtures/gpu/gpu_encode.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

#define GPU_IMPORT(name) __attribute__((import_module("runtime_gpu"), import_name(name)))
GPU_IMPORT("open") extern int32_t gpu_open(uint32_t, void *);
GPU_IMPORT("append") extern int32_t gpu_append(uint32_t, const void *, uint32_t);
GPU_IMPORT("completions") extern int32_t gpu_completions(uint32_t, void *, uint32_t, int64_t, void *);
GPU_IMPORT("payload") extern int32_t gpu_payload(uint32_t, const void *, void *, uint32_t);
GPU_IMPORT("close") extern int32_t gpu_close(uint32_t);

enum { NOBODYS = 77, FAR = 0x7ffffff0, MANY = 20000,
       FIRST_HANDLE = 2, AT_ONCE = 32 };
#define SOON_NS 1000000

/* A whole record of a kind that nobody knows. */
static const uint32_t UNKNOWN[2] = {0x7fff, 8};

static uint32_t connection;
static uint32_t token;
static uint8_t replies[8192];
static uint8_t commands[4096];

/* How often each handle has been used on this connection. */
static uint32_t generations[AT_ONCE];

/* Asks for an adapter. Each answer has a handle of its own, which is given back before it is used again. */
static int32_t ask(uint32_t id) {
  WaffleGpuWriter writer = {commands, sizeof(commands), 0, 0};
  uint32_t at = ++token % AT_ONCE;
  uint32_t handle = FIRST_HANDLE + at;
  size_t start;
  if (generations[at]) {
    start = waffle_gpu_begin(&writer, WAFFLE_GPU_OP_RELEASE);
    waffle_gpu_u32(&writer, WAFFLE_GPU_OBJECT_ADAPTER);
    waffle_gpu_handle(&writer, handle, generations[at]);
    waffle_gpu_end(&writer, start);
  }
  start = waffle_gpu_begin(&writer, WAFFLE_GPU_OP_INSTANCE_REQUEST_ADAPTER);
  waffle_gpu_handle(&writer, handle, ++generations[at]);
  waffle_gpu_token(&writer, token);
  waffle_gpu_handle(&writer, WAFFLE_GPU_ROOT_ID, WAFFLE_GPU_ROOT_GENERATION);
  waffle_gpu_u32(&writer, 0); /* absent options */
  waffle_gpu_end(&writer, start);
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
/* Several at once, and in all more replies than their ring holds. */
static int32_t ask_often(void) {
  for (int i = 0; i < MANY; i++) {
    int32_t status = ask(connection);
    if (status) return status;
    if (i % AT_ONCE == AT_ONCE - 1 && (status = answered())) return status;
  }
  return 0;
}
static int32_t open_card(void) {
  memset(generations, 0, sizeof(generations));
  return gpu_open(0, &connection);
}
/* Waits until the page has heard of the connection. It hears that later than the program, and not at all when that is gone. */
static int32_t met(void) {
  char byte;
  return read(STDIN_FILENO, &byte, 1) == 1 ? 0 : -1;
}
/* Connects to the page's service, and waits until that has met it and closes. */
static int32_t meet_service(void) {
  struct sockaddr_un service = {.sun_family = AF_UNIX, .sun_path = "/tmp/service"};
  char byte;
  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (connect(fd, (struct sockaddr *)&service, sizeof(service))) return -1;
  int32_t length = (int32_t)read(fd, &byte, 1);
  close(fd);
  return length;
}
/* Reads until there is nothing more to come. Whether a last reply says why depends on who ends the connection first. */
static int32_t last(void) {
  int32_t length;
  while ((length = read_replies(-1)) >= 0) {}
  return length;
}
/* Reads until another thread is reading. */
static int32_t busy(void) {
  int32_t length;
  while ((length = read_replies(0)) >= 0) usleep(1000);
  return length;
}
static int32_t step(const char *what) {
  if (!strcmp(what, "open")) return open_card();
  if (!strcmp(what, "ask")) { int32_t status = ask(connection); return status ? status : answered(); }
  if (!strcmp(what, "often")) return ask_often();
  if (!strcmp(what, "met")) return met();
  if (!strcmp(what, "service")) return meet_service();
  if (!strcmp(what, "wait")) return read_replies(-1);
  if (!strcmp(what, "poll")) return read_replies(SOON_NS);
  if (!strcmp(what, "send")) return ask(connection);
  if (!strcmp(what, "last")) return last();
  if (!strcmp(what, "busy")) return busy();
  if (!strcmp(what, "close")) return gpu_close(connection);
  if (!strcmp(what, "nobodys")) return ask(NOBODYS);
  if (!strcmp(what, "far")) return gpu_append(connection, (const void *)FAR, 64);
  if (!strcmp(what, "flags")) return gpu_open(1, &connection);
  if (!strcmp(what, "id")) return (int32_t)connection;
  if (!strcmp(what, "bad")) return gpu_append(connection, UNKNOWN, sizeof(UNKNOWN));
  exit(2);
}
