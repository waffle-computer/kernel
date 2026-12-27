// A build-time code generator in miniature, like Blender's datatoc: read INPUT (`-` for standard
// input), transform it on a second thread, write a C source OUTPUT. Relative paths resolve against
// the working directory.
// Each failure has its own exit status so the command runner's callers can tell them apart.
#include <ctype.h>
#include <pthread.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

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

int main(int argc, char **argv) {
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
