/*
 * The server of a small site: a page with a script, a text from a file, and a WebSocket that says when the text has
 * changed and repeats what it hears. A third kind of connection counts bytes, and begins only when the text says so. Each
 * connection has a process of its own.
 */
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <arpa/inet.h>
#include <netinet/in.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <unistd.h>

#define LOOK_MS 50
#define TEXT_MAX 1024
#define FRAME_TEXT 0x81
#define FRAME_CLOSE 8
#define SHORT_FRAME 125

static const char PAGE[] =
    "<!doctype html><title>inside</title><output></output><script src=/app.js></script>";
static const char SCRIPT[] =
    "const show = async () => {\n"
    "  document.querySelector('output').textContent = await (await fetch('/text')).text()\n"
    "}\n"
    "globalThis.heard = []\n"
    "const socket = new WebSocket(`ws://${location.host}/changes`)\n"
    "socket.onopen = () => socket.send('hello')\n"
    "socket.onmessage = ({ data }) => (data === 'changed' ? show() : heard.push(data))\n"
    "void show()\n";

static uint32_t turned(uint32_t word, int by) { return (word << by) | (word >> (32 - by)); }

/* For less than 120 bytes. */
static void sha1(const char *text, unsigned char digest[20]) {
  uint32_t h[5] = {0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0};
  unsigned char all[128] = {0};
  size_t length = strlen(text), size = length < 56 ? 64 : 128;
  memcpy(all, text, length);
  all[length] = 0x80;
  all[size - 2] = (unsigned char)((length * 8) >> 8);
  all[size - 1] = (unsigned char)(length * 8);
  for (size_t from = 0; from < size; from += 64) {
    uint32_t w[80], a = h[0], b = h[1], c = h[2], d = h[3], e = h[4];
    for (int i = 0; i < 16; i++) {
      const unsigned char *at = all + from + i * 4;
      w[i] = (uint32_t)at[0] << 24 | (uint32_t)at[1] << 16 | (uint32_t)at[2] << 8 | at[3];
    }
    for (int i = 16; i < 80; i++) w[i] = turned(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
    for (int i = 0; i < 80; i++) {
      uint32_t f = b ^ c ^ d, k = i < 40 ? 0x6ED9EBA1 : 0xCA62C1D6;
      if (i < 20) f = (b & c) | (~b & d), k = 0x5A827999;
      else if (i >= 40 && i < 60) f = (b & c) | (b & d) | (c & d), k = 0x8F1BBCDC;
      uint32_t next = turned(a, 5) + f + e + k + w[i];
      e = d, d = c, c = turned(b, 30), b = a, a = next;
    }
    h[0] += a, h[1] += b, h[2] += c, h[3] += d, h[4] += e;
  }
  for (int i = 0; i < 20; i++) digest[i] = (unsigned char)(h[i / 4] >> (24 - 8 * (i % 4)));
}
static void base64(const unsigned char *bytes, size_t length, char *to) {
  static const char SIGNS[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  for (size_t at = 0; at < length; at += 3) {
    uint32_t bits = (uint32_t)bytes[at] << 16;
    if (at + 1 < length) bits |= (uint32_t)bytes[at + 1] << 8;
    if (at + 2 < length) bits |= bytes[at + 2];
    *to++ = SIGNS[bits >> 18];
    *to++ = SIGNS[bits >> 12 & 63];
    *to++ = at + 1 < length ? SIGNS[bits >> 6 & 63] : '=';
    *to++ = at + 2 < length ? SIGNS[bits & 63] : '=';
  }
  *to = 0;
}

static void put(int to, const void *bytes, size_t length) {
  for (const char *at = bytes; length > 0;) {
    ssize_t count = write(to, at, length);
    if (count <= 0) exit(1);
    at += count, length -= (size_t)count;
  }
}
static void get(int from, void *bytes, size_t length) {
  for (char *at = bytes; length > 0;) {
    ssize_t count = read(from, at, length);
    if (count <= 0) exit(0);
    at += count, length -= (size_t)count;
  }
}
static void answer(int to, const char *type, const char *body, size_t length) {
  char head[256];
  int size = snprintf(head, sizeof head,
                      "HTTP/1.1 200 OK\r\nContent-Type: %s\r\nContent-Length: %zu\r\n"
                      "Connection: close\r\n\r\n", type, length);
  put(to, head, (size_t)size);
  put(to, body, length);
}
static size_t text_of(const char *path, char text[TEXT_MAX]) {
  FILE *file = fopen(path, "r");
  size_t length = file ? fread(text, 1, TEXT_MAX - 1, file) : 0;
  if (file) fclose(file);
  text[length] = 0;
  return length;
}
static void say(int to, const char *text, size_t length) {
  unsigned char head[2] = {FRAME_TEXT, (unsigned char)length};
  put(to, head, sizeof head);
  put(to, text, length);
}
/* One short message, which is repeated. */
static void repeat(int peer) {
  unsigned char head[2], mask[4];
  char text[SHORT_FRAME];
  get(peer, head, sizeof head);
  size_t length = head[1] & 127;
  if (length > SHORT_FRAME) exit(1);
  get(peer, mask, sizeof mask);
  get(peer, text, length);
  if ((head[0] & 15) == FRAME_CLOSE) exit(0);
  for (size_t at = 0; at < length; at++) text[at] ^= (char)mask[at % 4];
  say(peer, text, length);
}
static void tell_changes(int peer, const char *key, const char *path) {
  char text[128], sign[32], head[256], last[TEXT_MAX], now[TEXT_MAX];
  unsigned char digest[20];
  snprintf(text, sizeof text, "%.24s258EAFA5-E914-47DA-95CA-C5AB0DC85B11", key);
  sha1(text, digest);
  base64(digest, sizeof digest, sign);
  int size = snprintf(head, sizeof head,
                      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n"
                      "Connection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n", sign);
  put(peer, head, (size_t)size);
  text_of(path, last);
  for (struct pollfd at = {.fd = peer, .events = POLLIN};;) {
    if (poll(&at, 1, LOOK_MS) > 0) repeat(peer);
    text_of(path, now);
    if (strcmp(now, last) == 0) continue;
    strcpy(last, now);
    say(peer, "changed", strlen("changed"));
  }
}
/* `early` of them have come with the head. */
static void count_bytes(int peer, const char *path, size_t early, size_t wanted) {
  static const char HEAD[] = "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\n\r\n";
  char text[TEXT_MAX], some[1 << 16];
  size_t seen = early;
  put(peer, HEAD, strlen(HEAD));
  while (text_of(path, text), strcmp(text, "go")) usleep(LOOK_MS * 1000);
  while (seen < wanted) {
    ssize_t count = read(peer, some, sizeof some);
    if (count <= 0) exit(1);
    seen += (size_t)count;
  }
  int size = snprintf(text, sizeof text, "%zu", seen);
  put(peer, text, (size_t)size);
}
static void serve(int peer, const char *path) {
  static const char COUNT[] = "GET /count/", KEY[] = "\r\nSec-WebSocket-Key: ";
  char asked[8192], text[TEXT_MAX];
  size_t length = 0;
  do {
    ssize_t count = read(peer, asked + length, sizeof asked - 1 - length);
    if (count <= 0) exit(0);
    length += (size_t)count;
    asked[length] = 0;
  } while (!strstr(asked, "\r\n\r\n"));
  if (strncmp(asked, COUNT, strlen(COUNT)) == 0) {
    size_t head = (size_t)(strstr(asked, "\r\n\r\n") + 4 - asked);
    return count_bytes(peer, path, length - head, strtoul(asked + strlen(COUNT), NULL, 10));
  }
  char *key = strcasestr(asked, KEY);
  if (key) return tell_changes(peer, key + strlen(KEY), path);
  if (strncmp(asked, "GET /text ", 10) == 0)
    return answer(peer, "text/plain", text, text_of(path, text));
  /* What the server was asked, for a test of what gets through. */
  if (strncmp(asked, "GET /asked", 10) == 0) return answer(peer, "text/plain", asked, length);
  if (strncmp(asked, "GET /app.js ", 12) == 0)
    return answer(peer, "text/javascript", SCRIPT, strlen(SCRIPT));
  answer(peer, "text/html", PAGE, strlen(PAGE));
}

int main(int count, char **given) {
  if (count != 3) return 2;
  struct sockaddr_in at = {.sin_family = AF_INET, .sin_port = htons((uint16_t)atoi(given[1]))};
  at.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  int listener = socket(AF_INET, SOCK_STREAM, 0), on = 1;
  setsockopt(listener, SOL_SOCKET, SO_REUSEADDR, &on, sizeof on);
  if (bind(listener, (struct sockaddr *)&at, sizeof at) || listen(listener, 16)) return 1;
  signal(SIGCHLD, SIG_IGN);
  printf("%d\n", getpid());
  fflush(stdout);
  for (;;) {
    int peer = accept(listener, NULL, NULL);
    if (peer < 0) continue;
    if (fork() == 0) {
      serve(peer, given[2]);
      return 0;
    }
    close(peer);
  }
}
