/* Presents solid frames as its stdin asks, for a page that plays the compositor. */
#include "gpu_encode.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#define GPU_IMPORT(name) __attribute__((import_module("runtime_gpu"), import_name(name)))
GPU_IMPORT("open") extern int32_t gpu_open(uint32_t, void *);
GPU_IMPORT("append") extern int32_t gpu_append(uint32_t, const void *, uint32_t);
GPU_IMPORT("completions") extern int32_t gpu_completions(uint32_t, void *, uint32_t, int64_t, void *);
GPU_IMPORT("close") extern int32_t gpu_close(uint32_t);

enum { FRAME_SIZE = 64, FIRST_FRAME_HANDLE = 64, FRAME_HANDLES = 8, LINE_BYTES = 64 };

static uint32_t connection;
static uint32_t surface;
static uint32_t next_handle = FIRST_FRAME_HANDLE;
static uint32_t next_token = 1;
static unsigned credits;
static unsigned lost;
static unsigned failed;
static uint8_t bytes[8192];
static WaffleGpuWriter writer = {bytes, sizeof(bytes), 0, 0};

static void fail(const char *stage, int32_t status) {
  fprintf(stderr, "PRESENT_FAIL stage=%s status=%d\n", stage, status);
  exit(1);
}
static void append(void) {
  if (writer.error || writer.offset == 0) fail("encode", -28);
  int32_t status = gpu_append(connection, bytes, (uint32_t)writer.offset);
  if (status) fail("append", status);
  writer.offset = 0;
}
static void event(const uint8_t *record, uint32_t kind) {
  if (kind == WAFFLE_GPU_REPLY_FRAME_CREDIT) { credits++; return; }
  if (kind == WAFFLE_GPU_REPLY_SURFACE_LOST) { lost++; return; }
  if (kind == WAFFLE_GPU_REPLY_PRESENT_FAILED) { failed++; return; }
  fail("event", (int32_t)gpu_read_u32(record + 12));
}
/* Copies the reply to `token` into `reply`, or drains what has arrived when token is zero. */
static void receive(uint32_t token, uint8_t reply[64]) {
  uint8_t replies[8192], written[4];
  int found = 0;
  do {
    memset(written, 0, sizeof(written));
    int32_t status = gpu_completions(connection, replies, sizeof(replies), token ? -1 : 0, written);
    if (status) fail("completions", status);
    uint32_t total = gpu_read_u32(written);
    for (uint32_t offset = 0; offset < total;) {
      const uint8_t *record = replies + offset;
      uint32_t length = gpu_read_u32(record + 4), answered = gpu_read_u32(record + 8);
      offset += length;
      if (!answered) { event(record, record[0] | (uint32_t)record[1] << 8); continue; }
      if (answered != token || found++) fail("reply-token", (int32_t)answered);
      if (gpu_read_u32(record + 12)) fail("reply-status", (int32_t)gpu_read_u32(record + 12));
      memcpy(reply, record, length < 64 ? length : 64);
    }
  } while (token && !found);
}
static void bind_surface(uint32_t binding, uint32_t present_mode) {
  surface = next_handle;
  next_handle += FRAME_HANDLES;
  size_t start = waffle_gpu_begin(&writer, WAFFLE_GPU_OP_INSTANCE_CREATE_SURFACE);
  gpu_object(&writer, surface);
  waffle_gpu_handle(&writer, WAFFLE_GPU_ROOT_ID, WAFFLE_GPU_ROOT_GENERATION);
  waffle_gpu_u32(&writer, 1);
  waffle_gpu_u32(&writer, WAFFLE_GPU_SURFACE_SOURCE_WAFFLE);
  waffle_gpu_u32(&writer, binding);
  waffle_gpu_string(&writer, "", 0);
  waffle_gpu_end(&writer, start);
  start = waffle_gpu_begin(&writer, WAFFLE_GPU_OP_SURFACE_CONFIGURE);
  gpu_object(&writer, surface);
  waffle_gpu_u32(&writer, 0); /* chain */
  gpu_object(&writer, DEVICE);
  waffle_gpu_u32(&writer, WAFFLE_GPU_ENUM_TEXTURE_FORMAT_BGRA8_UNORM);
  waffle_gpu_u64(&writer, WAFFLE_GPU_BITFLAG_TEXTURE_USAGE_RENDER_ATTACHMENT);
  waffle_gpu_u32(&writer, FRAME_SIZE);
  waffle_gpu_u32(&writer, FRAME_SIZE);
  waffle_gpu_u32(&writer, 0); /* view formats */
  waffle_gpu_u32(&writer, WAFFLE_GPU_ENUM_COMPOSITE_ALPHA_MODE_OPAQUE);
  waffle_gpu_u32(&writer, present_mode);
  waffle_gpu_end(&writer, start);
  append();
  puts("BOUND");
}
static void release_frame(const GpuFixtureFrame *frame) {
  gpu_release(&writer, WAFFLE_GPU_OBJECT_TEXTURE_VIEW, frame->view);
  gpu_release(&writer, WAFFLE_GPU_OBJECT_COMMAND_ENCODER, frame->encoder);
  gpu_release(&writer, WAFFLE_GPU_OBJECT_RENDER_PASS_ENCODER, frame->pass);
  gpu_release(&writer, WAFFLE_GPU_OBJECT_COMMAND_BUFFER, frame->commands);
  gpu_release(&writer, WAFFLE_GPU_OBJECT_TEXTURE, frame->texture);
  append();
}
/* Returns the frame's ticket, or zero when the surface has no room for it. */
static uint32_t present(const double colour[4]) {
  uint8_t reply[64] = {0};
  const GpuFixtureFrame frame = gpu_frame(next_handle);
  next_handle += FRAME_HANDLES;
  uint32_t token = next_token++;
  size_t start = waffle_gpu_begin(&writer, WAFFLE_GPU_OP_SURFACE_GET_CURRENT_TEXTURE);
  gpu_object(&writer, frame.texture);
  waffle_gpu_token(&writer, token);
  gpu_object(&writer, surface);
  waffle_gpu_end(&writer, start);
  append();
  receive(token, reply);
  uint32_t status = gpu_read_u32(reply + WAFFLE_GPU_REPLY_SURFACE_TEXTURE_STATUS_OFFSET);
  if (status == WAFFLE_GPU_ENUM_SURFACE_GET_CURRENT_TEXTURE_STATUS_TIMEOUT) {
    gpu_release(&writer, WAFFLE_GPU_OBJECT_TEXTURE, frame.texture);
    append();
    return 0;
  }
  if (status != WAFFLE_GPU_ENUM_SURFACE_GET_CURRENT_TEXTURE_STATUS_SUCCESS_OPTIMAL)
    fail("acquire", (int32_t)status);
  gpu_created(&writer, WAFFLE_GPU_OP_TEXTURE_CREATE_VIEW, frame.view, frame.texture);
  gpu_created(&writer, WAFFLE_GPU_OP_DEVICE_CREATE_COMMAND_ENCODER, frame.encoder, DEVICE);
  gpu_encode_frame(&writer, &frame, WAFFLE_GPU_ENUM_LOAD_OP_CLEAR, colour, 0);
  gpu_submit_frame(&writer, &frame);
  token = next_token++;
  start = waffle_gpu_begin(&writer, WAFFLE_GPU_OP_SURFACE_PRESENT);
  waffle_gpu_token(&writer, token);
  gpu_object(&writer, surface);
  waffle_gpu_end(&writer, start);
  append();
  receive(token, reply);
  status = gpu_read_u32(reply + WAFFLE_GPU_REPLY_PRESENT_STATUS_OFFSET);
  if (status != WAFFLE_GPU_ENUM_STATUS_SUCCESS) fail("present", (int32_t)status);
  release_frame(&frame);
  return gpu_read_u32(reply + WAFFLE_GPU_REPLY_PRESENT_TICKET_OFFSET);
}
static void present_once(const double colour[4]) {
  uint32_t ticket = present(colour);
  if (ticket) printf("TICKET %u\n", ticket);
  else puts("TIMEOUT");
}
static void command(const char *line) {
  static const double red[4] = {1, 0, 0, 1}, green[4] = {0, 1, 0, 1}, blue[4] = {0, 0, 1, 1};
  unsigned value = 0;
  if (sscanf(line, "fifo %u", &value) == 1) { bind_surface(value, WAFFLE_GPU_ENUM_PRESENT_MODE_FIFO); return; }
  if (sscanf(line, "mailbox %u", &value) == 1) { bind_surface(value, WAFFLE_GPU_ENUM_PRESENT_MODE_MAILBOX); return; }
  if (!strcmp(line, "red")) { present_once(red); return; }
  if (!strcmp(line, "green")) { present_once(green); return; }
  if (!strcmp(line, "blue")) { present_once(blue); return; }
  if (sscanf(line, "flood %u", &value) == 1) {
    uint32_t last = 0, refused = 0;
    for (unsigned frame = 0; frame < value; ++frame) {
      uint32_t ticket = present(red);
      if (ticket) last = ticket; else ++refused;
    }
    printf("FLOODED last=%u refused=%u\n", last, refused);
    return;
  }
  if (!strcmp(line, "events")) {
    receive(0, NULL);
    printf("EVENTS credits=%u lost=%u failed=%u\n", credits, lost, failed);
    return;
  }
  fail("command", -28);
}
static void request(uint32_t status_offset) {
  uint8_t reply[64] = {0};
  append();
  receive(next_token++, reply);
  if (gpu_read_u32(reply + status_offset) != 1) fail("request", (int32_t)gpu_read_u32(reply + status_offset));
}
int main(void) {
  uint8_t opened[4] = {0};
  char line[LINE_BYTES];
  setvbuf(stdout, NULL, _IOLBF, 0);
  int32_t status = gpu_open(0, opened);
  if (status) fail("open", status);
  connection = gpu_read_u32(opened);
  gpu_adapter(&writer, next_token);
  request(WAFFLE_GPU_REPLY_ADAPTER_STATUS_OFFSET);
  gpu_device(&writer, next_token);
  request(WAFFLE_GPU_REPLY_DEVICE_STATUS_OFFSET);
  gpu_queue(&writer);
  append();
  puts("READY");
  while (fgets(line, sizeof(line), stdin)) {
    line[strcspn(line, "\n")] = 0;
    command(line);
  }
  status = gpu_close(connection);
  if (status) fail("close", status);
  puts("CLOSED");
  return 0;
}
