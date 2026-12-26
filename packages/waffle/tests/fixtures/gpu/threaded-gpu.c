#include "../../../browser/gpu/generated/waffle_gpu_wire.h"
#include <pthread.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#define GPU_IMPORT(name) __attribute__((import_module("runtime_gpu"), import_name(name)))
GPU_IMPORT("open") extern int32_t gpu_open(uint32_t flags, uint32_t *out_id);
GPU_IMPORT("append") extern int32_t gpu_append(uint32_t id, const void *ptr, uint32_t length);
GPU_IMPORT("completions")
extern int32_t gpu_completions(uint32_t id, void *ptr, uint32_t length, int64_t ns, uint32_t *out);
GPU_IMPORT("payload")
extern int32_t gpu_payload(uint32_t id, const void *handle, void *ptr, uint32_t length);
GPU_IMPORT("close") extern int32_t gpu_close(uint32_t id);

enum {
  ERR_EBADF = -8,
  ERR_EBUSY = -10,
  ERR_EMFILE = -33,
  ERR_EPIPE = -64,
  HANDLE_ADAPTER = 2,
  HANDLE_DEVICE = 3,
  HANDLE_QUEUE = 4,
  HANDLE_BUFFER = 5,
  CONCURRENT_SCOPES = 8,
};

static pthread_mutex_t pub_lock = PTHREAD_MUTEX_INITIALIZER;
static uint32_t next_wire_token = 0;

static void die(const char *stage, int32_t status) {
  fprintf(stderr, "THREADED_GPU_FAIL stage=%s status=%d\n", stage, status);
  fflush(stderr);
  _exit(1);
}

static void expect_eq(int32_t actual, int32_t expected, const char *stage) {
  if (actual != expected) {
    fprintf(stderr, "THREADED_GPU_FAIL stage=%s actual=%d expected=%d\n", stage, actual, expected);
    fflush(stderr);
    _exit(1);
  }
}

static uint32_t read_u32(const uint8_t *p) {
  uint32_t value = 0;
  memcpy(&value, p, sizeof(value));
  return value;
}

static uint16_t read_u16(const uint8_t *p) {
  uint16_t value = 0;
  memcpy(&value, p, sizeof(value));
  return value;
}

static WaffleGpuHandle resolve_direct_handle(const void *obj, uint32_t kind, void *userdata) {
  (void)kind;
  (void)userdata;
  WaffleGpuHandle h = {0, 0};
  if (obj != NULL) memcpy(&h, obj, sizeof(h));
  return h;
}

static uint32_t alloc_token_locked(void) {
  return ++next_wire_token;
}

static void submit_bytes(uint32_t conn, const uint8_t *data, size_t len, const char *stage) {
  expect_eq(gpu_append(conn, data, (uint32_t)len), 0, stage);
}

static void send_request_adapter(uint32_t conn, uint32_t *out_token) {
  uint8_t buf[256];
  WaffleGpuWriter writer = {buf, sizeof(buf), 0, 0};
  WaffleGpuEncodeContext ctx = {&writer, resolve_direct_handle, NULL};
  WaffleGpuHandle root = {WAFFLE_GPU_ROOT_ID, WAFFLE_GPU_ROOT_GENERATION};
  WaffleGpuHandle adapter = {HANDLE_ADAPTER, 1u};
  pthread_mutex_lock(&pub_lock);
  uint32_t tok = alloc_token_locked();
  waffle_gpu_encode_call_instance_request_adapter(&ctx, adapter, tok, root, NULL);
  if (writer.error) die("encode-adapter", -1);
  submit_bytes(conn, buf, writer.offset, "append-adapter");
  pthread_mutex_unlock(&pub_lock);
  *out_token = tok;
}

static void send_request_device(uint32_t conn, uint32_t *out_token) {
  uint8_t buf[512];
  WaffleGpuWriter writer = {buf, sizeof(buf), 0, 0};
  WaffleGpuEncodeContext ctx = {&writer, resolve_direct_handle, NULL};
  WaffleGpuHandle adapter = {HANDLE_ADAPTER, 1u};
  WaffleGpuHandle device = {HANDLE_DEVICE, 1u};
  pthread_mutex_lock(&pub_lock);
  uint32_t tok = alloc_token_locked();
  waffle_gpu_encode_call_adapter_request_device(&ctx, device, tok, adapter, NULL);
  if (writer.error) die("encode-device", -1);
  submit_bytes(conn, buf, writer.offset, "append-device");
  pthread_mutex_unlock(&pub_lock);
  *out_token = tok;
}

static void send_error_scope(uint32_t conn, uint32_t *out_token) {
  uint8_t buf[256];
  WaffleGpuWriter writer = {buf, sizeof(buf), 0, 0};
  WaffleGpuEncodeContext ctx = {&writer, resolve_direct_handle, NULL};
  WaffleGpuHandle device = {HANDLE_DEVICE, 1u};
  pthread_mutex_lock(&pub_lock);
  uint32_t tok = alloc_token_locked();
  waffle_gpu_encode_call_device_push_error_scope(&ctx, device, WGPUErrorFilter_Validation);
  waffle_gpu_encode_call_device_pop_error_scope(&ctx, tok, device);
  if (writer.error) die("encode-scope", -1);
  submit_bytes(conn, buf, writer.offset, "append-scope");
  pthread_mutex_unlock(&pub_lock);
  *out_token = tok;
}

static void wait_reply_kind(uint32_t conn, uint16_t want_kind, uint32_t want_token) {
  uint8_t replies[8192];
  for (;;) {
    uint32_t written = 0;
    expect_eq(gpu_completions(conn, replies, sizeof(replies), -1, &written), 0, "completions");
    uint32_t off = 0;
    while (off < written) {
      if (written - off < WAFFLE_GPU_COMPLETION_HEADER_SIZE) die("short-reply", -1);
      uint16_t kind = read_u16(replies + off);
      uint32_t len = read_u32(replies + off + 4);
      uint32_t tok = read_u32(replies + off + 8);
      if (len < WAFFLE_GPU_COMPLETION_HEADER_SIZE || len > written - off) die("bad-reply-len", -1);
      if (kind == want_kind && tok == want_token) return;
      off += len;
    }
  }
}

static void bootstrap_device(uint32_t conn) {
  uint32_t tok = 0;
  send_request_adapter(conn, &tok);
  wait_reply_kind(conn, WAFFLE_GPU_REPLY_ADAPTER, tok);
  send_request_device(conn, &tok);
  wait_reply_kind(conn, WAFFLE_GPU_REPLY_DEVICE, tok);
}

static void sleep_ms(uint32_t ms) {
  struct timespec ts = {(time_t)(ms / 1000u), (long)((ms % 1000u) * 1000000u)};
  nanosleep(&ts, NULL);
}

/* Mode 1: Sibling already executing Wasm when main calls open(). */
typedef struct {
  atomic_int sibling_ready;
  atomic_int main_opened;
  uint32_t conn;
} AfterMainOpenState;

static void *after_main_open_worker(void *arg) {
  AfterMainOpenState *state = (AfterMainOpenState *)arg;
  atomic_store_explicit(&state->sibling_ready, 1, memory_order_release);
  while (atomic_load_explicit(&state->main_opened, memory_order_acquire) == 0) sched_yield();
  bootstrap_device(state->conn);
  uint32_t tok = 0;
  send_error_scope(state->conn, &tok);
  wait_reply_kind(state->conn, WAFFLE_GPU_REPLY_ERROR_SCOPE, tok);
  expect_eq(gpu_close(state->conn), 0, "sibling-close");
  return NULL;
}

static int run_sibling_after_main_open(void) {
  AfterMainOpenState state = {0, 0, 0};
  pthread_t worker;
  expect_eq(pthread_create(&worker, NULL, after_main_open_worker, &state), 0, "pthread-create");
  while (atomic_load_explicit(&state.sibling_ready, memory_order_acquire) == 0) sched_yield();
  uint32_t conn = 0;
  expect_eq(gpu_open(0, &conn), 0, "main-open");
  expect_eq((int32_t)conn, 1, "conn-id");
  state.conn = conn;
  atomic_store_explicit(&state.main_opened, 1, memory_order_release);
  expect_eq(pthread_join(worker, NULL), 0, "pthread-join");
  uint8_t probe[16] = {0};
  WaffleGpuWriter writer = {probe, sizeof(probe), 0, 0};
  WaffleGpuEncodeContext ctx = {&writer, resolve_direct_handle, NULL};
  WaffleGpuHandle dev = {HANDLE_DEVICE, 1u};
  waffle_gpu_encode_call_device_push_error_scope(&ctx, dev, WGPUErrorFilter_Validation);
  expect_eq(gpu_append(conn, probe, (uint32_t)writer.offset), ERR_EPIPE, "append-after-close");
  uint32_t reopened = 0;
  expect_eq(gpu_open(0, &reopened), 0, "reopen-after-close");
  expect_eq(gpu_close(reopened), 0, "close-reopened");
  puts("THREADED_GPU_OK mode=sibling-after-main-open");
  return 0;
}

/* Mode 2: Opening sibling returns normally while main keeps rendering. */
typedef struct {
  uint32_t conn;
} OpenerState;

static void *opener_worker(void *arg) {
  OpenerState *state = (OpenerState *)arg;
  expect_eq(gpu_open(0, &state->conn), 0, "sibling-open");
  return NULL;
}

static int run_sibling_opens_and_returns(void) {
  OpenerState state = {0};
  pthread_t worker;
  expect_eq(pthread_create(&worker, NULL, opener_worker, &state), 0, "pthread-create");
  expect_eq(pthread_join(worker, NULL), 0, "pthread-join");
  expect_eq((int32_t)state.conn, 1, "opened-id");
  bootstrap_device(state.conn);
  uint32_t tok = 0;
  send_error_scope(state.conn, &tok);
  wait_reply_kind(state.conn, WAFFLE_GPU_REPLY_ERROR_SCOPE, tok);
  expect_eq(gpu_close(state.conn), 0, "main-close");
  puts("THREADED_GPU_OK mode=sibling-opens-and-returns");
  return 0;
}

/* Mode 3: Simultaneous open() from two threads + stale IDs / reopen checks. */
typedef struct {
  atomic_int ready;
  atomic_int go;
  int32_t sibling_status;
  uint32_t sibling_conn;
} RaceOpenState;

static void *race_open_worker(void *arg) {
  RaceOpenState *state = (RaceOpenState *)arg;
  atomic_store_explicit(&state->ready, 1, memory_order_release);
  while (atomic_load_explicit(&state->go, memory_order_acquire) == 0) sched_yield();
  state->sibling_status = gpu_open(0, &state->sibling_conn);
  return NULL;
}

static int run_simultaneous_open(void) {
  RaceOpenState state = {0, 0, -1, 0};
  pthread_t worker;
  expect_eq(pthread_create(&worker, NULL, race_open_worker, &state), 0, "pthread-create");
  while (atomic_load_explicit(&state.ready, memory_order_acquire) == 0) sched_yield();
  atomic_store_explicit(&state.go, 1, memory_order_release);
  uint32_t main_conn = 0;
  int32_t main_status = gpu_open(0, &main_conn);
  expect_eq(pthread_join(worker, NULL), 0, "pthread-join");
  int ok_count = (main_status == 0 ? 1 : 0) + (state.sibling_status == 0 ? 1 : 0);
  int emfile_count = (main_status == ERR_EMFILE ? 1 : 0) + (state.sibling_status == ERR_EMFILE ? 1 : 0);
  expect_eq(ok_count, 1, "race-open-winner");
  expect_eq(emfile_count, 1, "race-open-loser");
  uint32_t conn = main_status == 0 ? main_conn : state.sibling_conn;
  expect_eq((int32_t)conn, 1, "race-conn-id");
  bootstrap_device(conn);
  expect_eq(gpu_close(conn), 0, "close-winner");
  expect_eq(gpu_close(conn), 0, "close-idempotent");
  expect_eq(gpu_close(2u), ERR_EBADF, "close-stale-id");
  uint8_t unused = 0;
  expect_eq(gpu_append(2u, &unused, 0), ERR_EBADF, "append-stale-id");
  uint32_t again = 0;
  expect_eq(gpu_open(0, &again), 0, "reopen");
  expect_eq(gpu_close(again), 0, "close-reopened");
  puts("THREADED_GPU_OK mode=simultaneous-open");
  return 0;
}

/* Mode 4: Cross-thread create->handoff->submit ordering + concurrent submissions/releases/waits. */
typedef struct {
  uint32_t conn;
  uint32_t tokens[CONCURRENT_SCOPES];
  uint32_t index;
} HandoffWorkerArg;

static void *handoff_worker(void *arg) {
  HandoffWorkerArg *work = (HandoffWorkerArg *)arg;
  WaffleGpuHandle queue = {HANDLE_QUEUE, 1u};
  WaffleGpuHandle buffer = {HANDLE_BUFFER, 1u};
  uint32_t payload_data[4] = {0x11223344u, work->index, 0x55667788u, 0x99aabbccu};
  uint8_t cmd[256];
  WaffleGpuWriter writer = {cmd, sizeof(cmd), 0, 0};
  WaffleGpuEncodeContext ctx = {&writer, resolve_direct_handle, NULL};
  waffle_gpu_encode_call_queue_write_buffer(
      &ctx, queue, (WGPUBuffer)&buffer, (uint64_t)(work->index * 16u), payload_data,
      sizeof(payload_data));
  if (writer.error) die("encode-write-buffer", -1);
  /* Intentional unlocked concurrent append to exercise RecordRing WRITER serialization. */
  submit_bytes(work->conn, cmd, writer.offset, "concurrent-write-buffer");
  for (uint32_t i = 0; i < CONCURRENT_SCOPES; ++i) send_error_scope(work->conn, &work->tokens[i]);
  return NULL;
}

static int run_cross_thread_handoff(void) {
  uint32_t conn = 0;
  expect_eq(gpu_open(0, &conn), 0, "handoff-open");
  bootstrap_device(conn);
  uint8_t setup[512];
  WaffleGpuWriter writer = {setup, sizeof(setup), 0, 0};
  WaffleGpuEncodeContext ctx = {&writer, resolve_direct_handle, NULL};
  WaffleGpuHandle device = {HANDLE_DEVICE, 1u};
  WaffleGpuHandle queue = {HANDLE_QUEUE, 1u};
  WaffleGpuHandle buffer = {HANDLE_BUFFER, 1u};
  waffle_gpu_encode_call_device_get_queue(&ctx, queue, device);
  WGPUBufferDescriptor desc = {0};
  desc.usage = WGPUBufferUsage_CopyDst | WGPUBufferUsage_CopySrc;
  desc.size = 64u;
  waffle_gpu_encode_call_device_create_buffer(&ctx, buffer, device, &desc);
  if (writer.error) die("encode-setup", -1);
  submit_bytes(conn, setup, writer.offset, "append-setup");

  HandoffWorkerArg a = {conn, {0}, 0u};
  HandoffWorkerArg b = {conn, {0}, 1u};
  pthread_t t1, t2;
  expect_eq(pthread_create(&t1, NULL, handoff_worker, &a), 0, "create-t1");
  expect_eq(pthread_create(&t2, NULL, handoff_worker, &b), 0, "create-t2");
  expect_eq(pthread_join(t1, NULL), 0, "join-t1");
  expect_eq(pthread_join(t2, NULL), 0, "join-t2");

  uint32_t remaining = CONCURRENT_SCOPES * 2u;
  uint8_t replies[8192];
  while (remaining > 0) {
    uint32_t written = 0;
    expect_eq(gpu_completions(conn, replies, sizeof(replies), -1, &written), 0, "drain-handoff");
    uint32_t off = 0;
    while (off < written) {
      uint16_t kind = read_u16(replies + off);
      uint32_t len = read_u32(replies + off + 4);
      if (kind == WAFFLE_GPU_REPLY_ERROR_SCOPE) {
        uint32_t err_type = read_u32(replies + off + WAFFLE_GPU_REPLY_ERROR_SCOPE_TYPE_OFFSET);
        expect_eq((int32_t)err_type, (int32_t)WAFFLE_GPU_ENUM_ERROR_TYPE_NO_ERROR, "scope-clean");
        remaining--;
      }
      off += len;
    }
  }
  uint8_t rel[64];
  WaffleGpuWriter rw = {rel, sizeof(rel), 0, 0};
  size_t s = waffle_gpu_begin(&rw, WAFFLE_GPU_OP_RELEASE);
  waffle_gpu_u32(&rw, WAFFLE_GPU_OBJECT_BUFFER);
  waffle_gpu_handle(&rw, HANDLE_BUFFER, 1u);
  waffle_gpu_end(&rw, s);
  submit_bytes(conn, rel, rw.offset, "release-buffer");
  expect_eq(gpu_close(conn), 0, "handoff-close");
  puts("THREADED_GPU_OK mode=cross-thread-handoff");
  return 0;
}

/* Mode 5: Full-import reader exclusion (-EBUSY) while Thread A sleeps in completions(). */
typedef struct {
  uint32_t conn;
  atomic_int sleeping;
  uint32_t want_token;
  int32_t status;
  uint32_t bytes;
} ReaderExclusionState;

static void *sleeping_reader_worker(void *arg) {
  ReaderExclusionState *state = (ReaderExclusionState *)arg;
  uint8_t replies[4096];
  uint32_t written = 0;
  atomic_store_explicit(&state->sleeping, 1, memory_order_release);
  int32_t status = ERR_EBUSY;
  while (status == ERR_EBUSY) {
    status = gpu_completions(state->conn, replies, sizeof(replies), -1, &written);
    if (status == ERR_EBUSY) sched_yield();
  }
  state->status = status;
  state->bytes = written;
  if (state->status == 0 && written >= WAFFLE_GPU_COMPLETION_HEADER_SIZE) {
    uint16_t kind = read_u16(replies);
    uint32_t tok = read_u32(replies + 8);
    expect_eq((int32_t)kind, (int32_t)WAFFLE_GPU_REPLY_ERROR_SCOPE, "reader-reply-kind");
    expect_eq((int32_t)tok, (int32_t)state->want_token, "reader-reply-token");
  }
  return NULL;
}

static int run_reader_exclusion(void) {
  uint32_t conn = 0;
  expect_eq(gpu_open(0, &conn), 0, "reader-open");
  bootstrap_device(conn);
  ReaderExclusionState state = {conn, 0, next_wire_token + 1u, -1, 0};
  pthread_t reader;
  expect_eq(pthread_create(&reader, NULL, sleeping_reader_worker, &state), 0, "create-reader");
  while (atomic_load_explicit(&state.sleeping, memory_order_acquire) == 0) sched_yield();
  uint8_t contender[256];
  uint32_t contender_written = 0;
  int32_t busy = 0;
  for (int attempt = 0; attempt < 1000 && busy != ERR_EBUSY; ++attempt) {
    busy = gpu_completions(conn, contender, sizeof(contender), 0, &contender_written);
    if (busy != ERR_EBUSY) sleep_ms(1);
  }
  expect_eq(busy, ERR_EBUSY, "contending-reader-ebusy");
  uint32_t tok = 0;
  send_error_scope(conn, &tok);
  expect_eq((int32_t)tok, (int32_t)state.want_token, "expected-token");
  expect_eq(pthread_join(reader, NULL), 0, "join-reader");
  expect_eq(state.status, 0, "reader-status");
  if (state.bytes == 0) die("reader-empty", -1);

  /* Queue another reply and close; drain committed records cleanly under the reader guard. */
  send_error_scope(conn, &tok);
  sleep_ms(30);
  expect_eq(gpu_close(conn), 0, "close-with-queued");
  uint8_t tail[4096];
  uint32_t tail_written = 0;
  int32_t drain_status = 0;
  int saw_reply_or_closed = 0;
  for (int i = 0; i < 8; ++i) {
    tail_written = 0;
    drain_status = gpu_completions(conn, tail, sizeof(tail), 0, &tail_written);
    if (drain_status == ERR_EPIPE) break;
    expect_eq(drain_status, 0, "drain-queued-under-guard");
    if (tail_written > 0) saw_reply_or_closed = 1;
  }
  expect_eq(drain_status, ERR_EPIPE, "post-drain-epipe");
  if (!saw_reply_or_closed) die("missing-queued-drain", -1);
  puts("THREADED_GPU_OK mode=reader-exclusion");
  return 0;
}

/* Mode 6: Memory growth past 32 MiB on an opted-in larger threaded GPU module. */
static void *growth_worker(void *arg) {
  uint8_t *block = (uint8_t *)arg;
  block[0] = 0x5au;
  block[40u * 1024u * 1024u - 1u] = 0xa5u;
  return NULL;
}

static int run_memory_growth(void) {
  const size_t size = 40u * 1024u * 1024u;
  uint8_t *block = (uint8_t *)malloc(size);
  if (!block) die("malloc-40mib", -1);
  memset(block, 0x33, size);
  pthread_t worker;
  expect_eq(pthread_create(&worker, NULL, growth_worker, block), 0, "growth-thread");
  expect_eq(pthread_join(worker, NULL), 0, "growth-join");
  if (block[0] != 0x5au || block[size - 1u] != 0xa5u) die("growth-verify", -1);
  free(block);
  uint32_t conn = 0;
  expect_eq(gpu_open(0, &conn), 0, "growth-open");
  bootstrap_device(conn);
  expect_eq(gpu_close(conn), 0, "growth-close");
  puts("THREADED_GPU_OK mode=memory-growth");
  return 0;
}

/* Mode 7: Hold READER in blocking completions() until abruptly stopped/signaled. */
static void *pause_reader_worker(void *arg) {
  uint32_t conn = *(uint32_t *)arg;
  uint8_t buf[1024];
  uint32_t written = 0;
  (void)gpu_completions(conn, buf, sizeof(buf), -1, &written);
  return NULL;
}

static int run_pause_in_completions(void) {
  uint32_t conn = 0;
  expect_eq(gpu_open(0, &conn), 0, "pause-open");
  bootstrap_device(conn);
  pthread_t worker;
  expect_eq(pthread_create(&worker, NULL, pause_reader_worker, &conn), 0, "pause-thread");
  sleep_ms(30);
  puts("THREADED_GPU_PAUSED");
  fflush(stdout);
  expect_eq(pthread_join(worker, NULL), 0, "pause-join");
  return 0;
}

/* Mode 8: Revoke during open(). */
static int run_pause_in_open(void) {
  uint32_t conn = 0;
  int32_t status = gpu_open(0, &conn);
  printf("THREADED_GPU_OPEN_RESULT status=%d\n", status);
  fflush(stdout);
  return status == ERR_EPIPE ? 0 : 1;
}

int main(int argc, char **argv) {
  const char *mode = argc > 1 ? argv[1] : "sibling-after-main-open";
  if (strcmp(mode, "sibling-after-main-open") == 0) return run_sibling_after_main_open();
  if (strcmp(mode, "sibling-opens-and-returns") == 0) return run_sibling_opens_and_returns();
  if (strcmp(mode, "simultaneous-open") == 0) return run_simultaneous_open();
  if (strcmp(mode, "cross-thread-handoff") == 0) return run_cross_thread_handoff();
  if (strcmp(mode, "reader-exclusion") == 0) return run_reader_exclusion();
  if (strcmp(mode, "memory-growth") == 0) return run_memory_growth();
  if (strcmp(mode, "pause-in-completions") == 0) return run_pause_in_completions();
  if (strcmp(mode, "pause-in-open") == 0) return run_pause_in_open();
  die("unknown-mode", -1);
  return 1;
}
