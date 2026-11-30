#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netdb.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

enum {
  HELLO = 1,
  STDIN = 2,
  STDIN_EOF = 3,
  SIGNAL = 5,
  STARTED = 16,
  STDOUT = 17,
  STDERR = 18,
  EXITED = 19,
  FAILED = 20,
  FILE_BEGIN = 32,
  FILE_DATA = 33,
  FILE_END = 34,
  FILED = 35,
  FILE_ACK = 36,
  READY = 48,
};

#define HEADER 5
#define MAX_FRAME (16u * 1024u * 1024u)
#define CHUNK 65536

static int writeAll(int fd, const void *data, size_t size) {
  const char *at = data;
  while (size > 0) {
    ssize_t n = write(fd, at, size);
    if (n < 0 && errno == EINTR) continue;
    if (n <= 0) return -1;
    at += n;
    size -= (size_t)n;
  }
  return 0;
}

static int readAll(int fd, void *data, size_t size) {
  char *at = data;
  while (size > 0) {
    ssize_t n = read(fd, at, size);
    if (n < 0 && errno == EINTR) continue;
    if (n <= 0) return -1;
    at += n;
    size -= (size_t)n;
  }
  return 0;
}

static int sendFrame(int fd, int type, const void *data, size_t size) {
  unsigned char head[HEADER];
  head[0] = (unsigned char)type;
  head[1] = (unsigned char)(size >> 24);
  head[2] = (unsigned char)(size >> 16);
  head[3] = (unsigned char)(size >> 8);
  head[4] = (unsigned char)size;
  if (writeAll(fd, head, HEADER) < 0) return -1;
  return size ? writeAll(fd, data, size) : 0;
}

static int sendText(int fd, int type, const char *text) {
  return sendFrame(fd, type, text, strlen(text));
}

static int readFrame(int fd, int *type, char **data, size_t *size) {
  unsigned char head[HEADER];
  if (readAll(fd, head, HEADER) < 0) return -1;
  uint32_t length = ((uint32_t)head[1] << 24) | ((uint32_t)head[2] << 16) |
                    ((uint32_t)head[3] << 8) | (uint32_t)head[4];
  if (length > MAX_FRAME) return -1;
  char *body = malloc(length + 1);
  if (!body) return -1;
  if (length && readAll(fd, body, length) < 0) {
    free(body);
    return -1;
  }
  body[length] = 0;
  *type = head[0];
  *data = body;
  *size = length;
  return 0;
}

static int dial(const char *host, int port) {
  char service[16];
  snprintf(service, sizeof service, "%d", port);
  struct addrinfo hints;
  memset(&hints, 0, sizeof hints);
  hints.ai_family = AF_INET;
  hints.ai_socktype = SOCK_STREAM;
  struct addrinfo *found = NULL;
  if (getaddrinfo(host, service, &hints, &found) != 0 || !found) return -1;
  int fd = socket(found->ai_family, found->ai_socktype, found->ai_protocol);
  if (fd >= 0 && connect(fd, found->ai_addr, found->ai_addrlen) < 0) {
    close(fd);
    fd = -1;
  }
  freeaddrinfo(found);
  if (fd < 0) return -1;
  int one = 1;
  setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof one);
  return fd;
}

static void makeDirs(const char *path) {
  char buffer[4096];
  snprintf(buffer, sizeof buffer, "%s", path);
  for (char *at = buffer + 1; *at; at++) {
    if (*at != '/') continue;
    *at = 0;
    mkdir(buffer, 0755);
    *at = '/';
  }
  mkdir(buffer, 0755);
}

static void makeParent(const char *path) {
  char buffer[4096];
  snprintf(buffer, sizeof buffer, "%s", path);
  char *slash = strrchr(buffer, '/');
  if (!slash || slash == buffer) return;
  *slash = 0;
  makeDirs(buffer);
}

struct upload {
  int fd;
  char path[4096];
  char temp[4200];
  mode_t mode;
};

static void beginFile(int sock, struct upload *file, char *data, size_t size) {
  char *mode = memchr(data, 0, size);
  snprintf(file->path, sizeof file->path, "%s", data);
  file->mode = mode && mode + 1 < data + size ? (mode_t)strtol(mode + 1, NULL, 8) : 0644;
  snprintf(file->temp, sizeof file->temp, "%s.%d.part", file->path, (int)getpid());
  makeParent(file->path);
  file->fd = open(file->temp, O_WRONLY | O_CREAT | O_TRUNC, 0600);
  if (file->fd < 0) sendText(sock, FAILED, strerror(errno));
}

static void endFile(int sock, struct upload *file) {
  if (file->fd < 0) return;
  close(file->fd);
  file->fd = -1;
  if (chmod(file->temp, file->mode) < 0 || rename(file->temp, file->path) < 0) {
    sendText(sock, FAILED, strerror(errno));
    unlink(file->temp);
    return;
  }
  sendText(sock, FILED, file->path);
}

static char **strings(char **at, char *end, int *count) {
  int n = atoi(*at);
  *at += strlen(*at) + 1;
  char **list = calloc((size_t)n + 1, sizeof *list);
  for (int i = 0; i < n && *at < end; i++) {
    list[i] = *at;
    *at += strlen(*at) + 1;
  }
  *count = n;
  return list;
}

static void nonBlocking(int fd) { fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK); }

static int forward(int from, int sock, int type) {
  char buffer[CHUNK];
  ssize_t n = read(from, buffer, sizeof buffer);
  if (n < 0 && (errno == EINTR || errno == EAGAIN)) return 1;
  if (n <= 0) return 0;
  return sendFrame(sock, type, buffer, (size_t)n) < 0 ? -1 : 1;
}

static void run(int sock, char *data, size_t size) {
  char *at = data;
  char *end = data + size;
  char *cwd = at;
  at += strlen(at) + 1;
  char *file = at;
  at += strlen(at) + 1;
  int argc = 0;
  int envc = 0;
  char **argv = strings(&at, end, &argc);
  char **envp = strings(&at, end, &envc);
  int in[2];
  int out[2];
  int err[2];
  if (pipe(in) < 0 || pipe(out) < 0 || pipe(err) < 0) {
    sendText(sock, FAILED, strerror(errno));
    return;
  }
  makeDirs(cwd);
  pid_t child = fork();
  if (child == 0) {
    dup2(in[0], 0);
    dup2(out[1], 1);
    dup2(err[1], 2);
    close(in[0]);
    close(in[1]);
    close(out[0]);
    close(out[1]);
    close(err[0]);
    close(err[1]);
    close(sock);
    signal(SIGPIPE, SIG_DFL);
    if (chdir(cwd) < 0) chdir("/");
    execve(file, argv, envp);
    dprintf(2, "%s: %s\n", argv[0] ? argv[0] : file, strerror(errno));
    _exit(errno == ENOENT ? 127 : 126);
  }
  close(in[0]);
  close(out[1]);
  close(err[1]);
  if (child < 0) {
    sendText(sock, FAILED, strerror(errno));
    return;
  }
  char started[32];
  snprintf(started, sizeof started, "%d", (int)child);
  sendText(sock, STARTED, started);
  nonBlocking(in[1]);
  int input = in[1];
  int outOpen = 1;
  int errOpen = 1;
  int sockOpen = 1;
  int closeInput = 0;
  char *pending = NULL;
  size_t pendingSize = 0;
  while (outOpen || errOpen) {
    struct pollfd fds[4];
    int n = 0;
    int outAt = -1, errAt = -1, sockAt = -1, inAt = -1;
    if (outOpen) {
      fds[n] = (struct pollfd){.fd = out[0], .events = POLLIN};
      outAt = n++;
    }
    if (errOpen) {
      fds[n] = (struct pollfd){.fd = err[0], .events = POLLIN};
      errAt = n++;
    }
    if (sockOpen) {
      fds[n] = (struct pollfd){.fd = sock, .events = POLLIN};
      sockAt = n++;
    }
    if (input >= 0 && pendingSize) {
      fds[n] = (struct pollfd){.fd = input, .events = POLLOUT};
      inAt = n++;
    }
    if (poll(fds, (nfds_t)n, -1) < 0) {
      if (errno == EINTR) continue;
      break;
    }
    if (outAt >= 0 && fds[outAt].revents) {
      int got = forward(out[0], sock, STDOUT);
      if (got < 0) break;
      if (!got) outOpen = 0;
    }
    if (errAt >= 0 && fds[errAt].revents) {
      int got = forward(err[0], sock, STDERR);
      if (got < 0) break;
      if (!got) errOpen = 0;
    }
    if (inAt >= 0 && fds[inAt].revents) {
      ssize_t wrote = write(input, pending, pendingSize);
      if (wrote > 0) {
        memmove(pending, pending + wrote, pendingSize - (size_t)wrote);
        pendingSize -= (size_t)wrote;
      } else if (wrote < 0 && errno != EAGAIN && errno != EINTR) {
        close(input);
        input = -1;
        pendingSize = 0;
      }
      if (!pendingSize && closeInput && input >= 0) {
        close(input);
        input = -1;
      }
    }
    if (sockAt >= 0 && fds[sockAt].revents) {
      int type;
      char *body;
      size_t length;
      if (readFrame(sock, &type, &body, &length) < 0) {
        sockOpen = 0;
        kill(child, SIGHUP);
        continue;
      }
      if (type == STDIN && input >= 0) {
        pending = realloc(pending, pendingSize + length);
        memcpy(pending + pendingSize, body, length);
        pendingSize += length;
      } else if (type == STDIN_EOF) {
        closeInput = 1;
        if (!pendingSize && input >= 0) {
          close(input);
          input = -1;
        }
      } else if (type == SIGNAL) {
        kill(child, atoi(body));
      }
      free(body);
    }
  }
  if (input >= 0) close(input);
  int status = 0;
  while (waitpid(child, &status, 0) < 0 && errno == EINTR) {
  }
  char exited[64];
  if (WIFSIGNALED(status))
    snprintf(exited, sizeof exited, "signal %d", WTERMSIG(status));
  else
    snprintf(exited, sizeof exited, "code %d", WEXITSTATUS(status));
  if (sockOpen) sendText(sock, EXITED, exited);
  free(pending);
}

static void serve(int sock, int busy) {
  struct upload file = {.fd = -1};
  int told = 0;
  for (;;) {
    int type;
    char *data;
    size_t size;
    if (readFrame(sock, &type, &data, &size) < 0) break;
    if (!told) {
      told = 1;
      char one = 1;
      writeAll(busy, &one, 1);
      close(busy);
    }
    if (type == FILE_BEGIN) {
      beginFile(sock, &file, data, size);
    } else if (type == FILE_DATA) {
      if (file.fd >= 0 && writeAll(file.fd, data, size) < 0) {
        sendText(sock, FAILED, strerror(errno));
        close(file.fd);
        file.fd = -1;
      } else {
        char acked[32];
        snprintf(acked, sizeof acked, "%zu", size);
        sendText(sock, FILE_ACK, acked);
      }
    } else if (type == FILE_END) {
      endFile(sock, &file);
    } else if (type == HELLO) {
      run(sock, data, size);
      free(data);
      break;
    }
    free(data);
  }
  if (!told) {
    char one = 1;
    writeAll(busy, &one, 1);
  }
}

int main(int argc, char **argv) {
  const char *host = argc > 1 ? argv[1] : "agent.slicc-darwin.invalid";
  int port = argc > 2 ? atoi(argv[2]) : 2;
  signal(SIGPIPE, SIG_IGN);
  if (argc <= 3 || strcmp(argv[3], "--foreground") != 0) {
    pid_t daemon = fork();
    if (daemon < 0) return 1;
    if (daemon > 0) return 0;
    setsid();
    int null = open("/dev/null", O_RDWR);
    if (null >= 0) {
      dup2(null, 0);
      dup2(null, 1);
      dup2(null, 2);
      if (null > 2) close(null);
    }
  }
  for (;;) {
    while (waitpid(-1, NULL, WNOHANG) > 0) {
    }
    int sock = dial(host, port);
    if (sock < 0) {
      usleep(200000);
      continue;
    }
    char pid[32];
    snprintf(pid, sizeof pid, "%d", (int)getpid());
    if (sendText(sock, READY, pid) < 0) {
      close(sock);
      usleep(200000);
      continue;
    }
    int busy[2];
    if (pipe(busy) < 0) {
      close(sock);
      usleep(200000);
      continue;
    }
    pid_t worker = fork();
    if (worker == 0) {
      close(busy[0]);
      serve(sock, busy[1]);
      _exit(0);
    }
    close(busy[1]);
    close(sock);
    char one;
    while (read(busy[0], &one, 1) < 0 && errno == EINTR) {
    }
    close(busy[0]);
  }
}
