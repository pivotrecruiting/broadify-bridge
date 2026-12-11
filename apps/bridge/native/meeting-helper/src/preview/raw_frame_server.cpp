#include "preview/raw_frame_server.h"

#include "preview/raw_frame_record.h"
#include "util/frame_fit.h"
#include "util/helper_event_log.h"
#include "util/pixel_swizzle.h"
#include "util/win_qos.h"

#if defined(__APPLE__)
#include <Accelerate/Accelerate.h>
#endif

#include <algorithm>
#include <cerrno>
#include <chrono>
#include <iostream>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#if defined(_WIN32)
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#else
#include <arpa/inet.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <sys/select.h>
#include <sys/socket.h>
#include <unistd.h>
#endif

namespace broadify::meeting {
namespace {

// A still program is re-sent at this pace. The macOS camera extension in the
// field ends its session after 1 s without data (and then shows its no-signal
// card), so the pace has to stay well below that: four records per timeout.
constexpr auto kRawFrameHeartbeatInterval = std::chrono::milliseconds(250);
constexpr uint64_t kRawFrameHeartbeatSequenceMask = 1ull << 63;
// A restarted helper can find the port still held by its predecessor for a
// moment: keep trying this long before giving up on the virtual camera.
constexpr auto kBindRetryWindow = std::chrono::seconds(3);
constexpr auto kBindRetryInterval = std::chrono::milliseconds(100);

enum class RawFrameProtocolVersion {
  V1,
  V2,
};

void closeSocketHandle(int socketHandle) {
#if defined(_WIN32)
  closesocket(socketHandle);
#else
  close(socketHandle);
#endif
}

void configureSocketForShutdownChecks(int socketHandle) {
#if defined(_WIN32)
  const int timeoutMs = 250;
  setsockopt(socketHandle, SOL_SOCKET, SO_RCVTIMEO, reinterpret_cast<const char *>(&timeoutMs), sizeof(timeoutMs));
#else
  timeval timeout{};
  timeout.tv_sec = 0;
  timeout.tv_usec = 250000;
  setsockopt(socketHandle, SOL_SOCKET, SO_RCVTIMEO, reinterpret_cast<const char *>(&timeout), sizeof(timeout));
#endif
}

void configureClientSocket(int socketHandle) {
  const int opt = 1;
#if defined(SO_NOSIGPIPE)
  setsockopt(socketHandle, SOL_SOCKET, SO_NOSIGPIPE, reinterpret_cast<const char *>(&opt), sizeof(opt));
#endif
  setsockopt(socketHandle, IPPROTO_TCP, TCP_NODELAY,
             reinterpret_cast<const char *>(&opt), sizeof(opt));
#if defined(_WIN32)
  const int sendTimeoutMs = 2000;
  const int receiveTimeoutMs = 5000;
  setsockopt(socketHandle, SOL_SOCKET, SO_SNDTIMEO, reinterpret_cast<const char *>(&sendTimeoutMs), sizeof(sendTimeoutMs));
  setsockopt(socketHandle, SOL_SOCKET, SO_RCVTIMEO, reinterpret_cast<const char *>(&receiveTimeoutMs), sizeof(receiveTimeoutMs));
#else
  timeval sendTimeout{};
  sendTimeout.tv_sec = 2;
  sendTimeout.tv_usec = 0;
  setsockopt(socketHandle, SOL_SOCKET, SO_SNDTIMEO, reinterpret_cast<const char *>(&sendTimeout), sizeof(sendTimeout));
  timeval receiveTimeout{};
  receiveTimeout.tv_sec = 5;
  receiveTimeout.tv_usec = 0;
  setsockopt(socketHandle, SOL_SOCKET, SO_RCVTIMEO, reinterpret_cast<const char *>(&receiveTimeout), sizeof(receiveTimeout));
#endif
  (void)opt;
}

void configureSenderBuffer(int socketHandle, const RawFrameStreamGeometry &geometry) {
  const int minimumBytes = static_cast<int>(
      std::max<size_t>(64 * 1024u,
                       static_cast<size_t>(geometry.width) * geometry.height * 4u * 2u));
  setsockopt(socketHandle, SOL_SOCKET, SO_SNDBUF,
             reinterpret_cast<const char *>(&minimumBytes), sizeof(minimumBytes));
}

int sendFlags() {
#if defined(MSG_NOSIGNAL)
  return MSG_NOSIGNAL;
#else
  return 0;
#endif
}

int lastSocketError() {
#if defined(_WIN32)
  return WSAGetLastError();
#else
  return errno;
#endif
}

void logRawSocketError(const char *operation, int errorCode) {
  std::cout << "{\"type\":\"meeting_vcam_raw\",\"event\":\"error\",\"operation\":\"" << operation
            << "\",\"error_code\":" << errorCode << "}" << std::endl;
}

bool sendAll(int socketHandle, const char *data, size_t size) {
  size_t bytesSent = 0;
  while (bytesSent < size) {
    const int result = send(
        socketHandle,
        data + bytesSent,
        static_cast<int>(size - bytesSent),
        sendFlags());
    if (result <= 0) {
      logRawSocketError("send", lastSocketError());
      return false;
    }
    bytesSent += static_cast<size_t>(result);
  }
  return true;
}

std::string readRequest(int socketHandle) {
  char buffer[1024];
  const int result = recv(socketHandle, buffer, static_cast<int>(sizeof(buffer) - 1u), 0);
  if (result <= 0) {
    return {};
  }
  buffer[result] = '\0';
  return std::string(buffer);
}

bool peerClosed(int socketHandle) {
  fd_set readSet;
  FD_ZERO(&readSet);
  FD_SET(socketHandle, &readSet);
  timeval timeout{};
  const int ready = select(socketHandle + 1, &readSet, nullptr, nullptr, &timeout);
  if (ready == 0) {
    return false;
  }
  if (ready < 0) {
    logRawSocketError("peer_select", lastSocketError());
    return true;
  }
  char byte = 0;
  const int result = recv(socketHandle, &byte, 1, MSG_PEEK);
  if (result == 0) {
    return true;
  }
  if (result < 0) {
    logRawSocketError("peer_peek", lastSocketError());
    return true;
  }
  return false;
}

void writeU32Le(std::vector<uint8_t> &data, size_t offset, uint32_t value) {
  data[offset + 0u] = static_cast<uint8_t>(value & 0xffu);
  data[offset + 1u] = static_cast<uint8_t>((value >> 8u) & 0xffu);
  data[offset + 2u] = static_cast<uint8_t>((value >> 16u) & 0xffu);
  data[offset + 3u] = static_cast<uint8_t>((value >> 24u) & 0xffu);
}

void writeU64Le(std::vector<uint8_t> &data, size_t offset, uint64_t value) {
  for (size_t i = 0; i < 8u; ++i) {
    data[offset + i] = static_cast<uint8_t>((value >> (i * 8u)) & 0xffu);
  }
}

size_t rawFrameHeaderSize(RawFrameProtocolVersion protocolVersion) {
  return protocolVersion == RawFrameProtocolVersion::V2 ? kBfrgHeaderV2Size
                                                        : kBfrgHeaderV1Size;
}

void writeBfrgHeaderV1(std::vector<uint8_t> &data,
                       size_t offset,
                       const BfrgRecordHeader &header) {
  writeU32Le(data, offset + 0u, kBfrgMagic);
  writeU32Le(data, offset + 4u, kBfrgVersion1);
  writeU32Le(data, offset + 8u, header.width);
  writeU32Le(data, offset + 12u, header.height);
  writeU32Le(data, offset + 16u, header.pixelFormat);
  writeU32Le(data, offset + 20u, header.payloadSize);
  writeU64Le(data, offset + 24u, header.sequence);
}

// Swizzles RGBA to BGRA in place (the fitted portrait frame is produced in
// the payload buffer itself, so there is no second full-frame buffer).
void swizzleRgbaToBgraInPlace(uint8_t *pixels, uint32_t width, uint32_t height) {
#if defined(__APPLE__)
  vImage_Buffer buffer;
  buffer.data = pixels;
  buffer.height = height;
  buffer.width = width;
  buffer.rowBytes = static_cast<size_t>(width) * 4u;
  const uint8_t kRgbaToBgra[4] = {2, 1, 0, 3};
  if (vImagePermuteChannels_ARGB8888(&buffer, &buffer, kRgbaToBgra, kvImageNoFlags) == kvImageNoError) {
    return;
  }
#endif
  const size_t pixelCount = static_cast<size_t>(width) * height;
  for (size_t pixel = 0u; pixel < pixelCount; ++pixel) {
    std::swap(pixels[pixel * 4u + 0u], pixels[pixel * 4u + 2u]);
  }
}

// Returns the geometry of the record that was written (what the client
// receives), which differs from the program frame for a portrait canvas.
FrameGeometry writeRawFramePayload(const PreviewFrame &frame,
                                   RawFrameProtocolVersion protocolVersion,
                                   std::vector<uint8_t> &payload) {
  const size_t headerSize = rawFrameHeaderSize(protocolVersion);
  // The virtual camera is a 16:9-only sink: a portrait program frame is
  // pillarboxed into 1920x1080 here, on the client's worker thread, so the
  // CMIO extension and the Windows VCam DLL keep seeing the frame size the
  // HTTP handshake advertised. Landscape frames take the unchanged path below.
  const FrameGeometry output = vcamOutputGeometry(frame.width, frame.height);
  const bool needsFit =
      output.width != frame.width || output.height != frame.height;
  const size_t pixelBytes = needsFit
      ? static_cast<size_t>(output.width) * output.height * 4u
      : frame.rgba.size();
  payload.resize(headerSize + pixelBytes);
  BfrgRecordHeader header;
  header.width = output.width;
  header.height = output.height;
  header.payloadSize = static_cast<uint32_t>(pixelBytes);
  header.sequence = frame.sequence;
  if (protocolVersion == RawFrameProtocolVersion::V2) {
    header.captureNs = frame.captureNs;
    writeBfrgHeaderV2(payload, 0u, header);
  } else {
    writeBfrgHeaderV1(payload, 0u, header);
  }

  uint8_t *dst = payload.data() + headerSize;
  const uint8_t *src = frame.rgba.data();
  if (needsFit) {
    if (frame.rgba.size() ==
            static_cast<size_t>(frame.width) * frame.height * 4u &&
        fitContainRgba(src, frame.width, frame.height,
                       static_cast<size_t>(frame.width) * 4u, dst,
                       output.width, output.height,
                       static_cast<size_t>(output.width) * 4u)) {
      swizzleRgbaToBgraInPlace(dst, output.width, output.height);
    } else {
      // Malformed frame: keep the record well-formed with an opaque black
      // image instead of sending uninitialised bytes.
      for (size_t offset = 0u; offset < pixelBytes; offset += 4u) {
        dst[offset + 0u] = 0u;
        dst[offset + 1u] = 0u;
        dst[offset + 2u] = 0u;
        dst[offset + 3u] = 255u;
      }
    }
    return output;
  }
#if defined(__APPLE__)
  // SIMD-accelerated RGBA->BGRA swizzle; the scalar loop cost several
  // milliseconds per frame per virtual-camera client.
  vImage_Buffer sourceBuffer;
  sourceBuffer.data = const_cast<uint8_t *>(src);
  sourceBuffer.height = frame.height;
  sourceBuffer.width = frame.width;
  sourceBuffer.rowBytes = static_cast<size_t>(frame.width) * 4u;
  vImage_Buffer destinationBuffer;
  destinationBuffer.data = dst;
  destinationBuffer.height = frame.height;
  destinationBuffer.width = frame.width;
  destinationBuffer.rowBytes = static_cast<size_t>(frame.width) * 4u;
  const uint8_t kRgbaToBgra[4] = {2, 1, 0, 3};
  if (vImagePermuteChannels_ARGB8888(&sourceBuffer, &destinationBuffer, kRgbaToBgra, kvImageNoFlags) == kvImageNoError) {
    return output;
  }
#endif
  swizzleRgbaToBgra(src, dst, frame.rgba.size() / 4u);
  return output;
}

void writeRawFrameKeepAlive(uint64_t sequence,
                            uint64_t captureNs,
                            std::vector<uint8_t> &payload) {
  payload.resize(kBfrgHeaderV2Size);
  BfrgRecordHeader header;
  header.payloadSize = 0u;
  header.sequence = sequence;
  header.captureNs = captureNs;
  writeBfrgHeaderV2(payload, 0u, header);
}

bool isVcamRawRunning(MeetingState &state) {
  std::lock_guard<std::mutex> lock(state.mutex);
  return state.vcamRawRunning;
}

class VcamClientCounter {
 public:
  explicit VcamClientCounter(MeetingState &state) : state_(state) {
    state_.continuity.vcamRawConnects.fetch_add(1u, std::memory_order_relaxed);
    std::lock_guard<std::mutex> lock(state_.mutex);
    ++state_.vcamTcpClientCount;
    state_.vcamClientCount =
        state_.vcamShmReaderCount + state_.vcamTcpClientCount;
    state_.programDirty = true;
    ++state_.programRevision;
  }

  ~VcamClientCounter() {
    std::lock_guard<std::mutex> lock(state_.mutex);
    state_.vcamTcpClientCount = std::max(0, state_.vcamTcpClientCount - 1);
    state_.vcamClientCount =
        state_.vcamShmReaderCount + state_.vcamTcpClientCount;
    state_.programDirty = true;
    ++state_.programRevision;
  }

 private:
  MeetingState &state_;
};

struct RawFrameWorker {
  std::thread thread;
  std::shared_ptr<std::atomic<bool>> completed;
};

void reapCompletedWorkers(std::vector<RawFrameWorker> &workers) {
  for (auto it = workers.begin(); it != workers.end();) {
    if (it->completed != nullptr &&
        it->completed->load(std::memory_order_acquire)) {
      if (it->thread.joinable()) {
        it->thread.join();
      }
      it = workers.erase(it);
    } else {
      ++it;
    }
  }
}

void streamFrames(int client,
                  const RawFrameStreamGeometry &geometry,
                  RawFrameProtocolVersion protocolVersion,
                  PreviewFrameStore &previewFrames,
                  MeetingState &state,
                  std::atomic<bool> &running) {
  ScopedWinMmcss senderThreadQos(L"Capture");
  configureSenderBuffer(client, geometry);
  const std::string header = buildRawFrameStreamHeader(geometry);
  if (!sendAll(client, header.c_str(), header.size())) {
    return;
  }

  // Keep a clear TCP boundary between the HTTP response headers and the first
  // raw frame header. The macOS CMIO extension reader validates the next bytes
  // after the HTTP handshake as the BFRG frame header; without a small pause,
  // header and frame bytes may be coalesced and the extension can lose the
  // first frame header while parsing HTTP.
  std::this_thread::sleep_for(std::chrono::milliseconds(50));

  uint64_t lastSequence = 0u;
  uint64_t heartbeatSequence = 0u;
  uint64_t lastCaptureNs = 0u;
  uint64_t sentFrames = 0u;
  std::vector<uint8_t> payload;
  auto lastSentAt = std::chrono::steady_clock::now();
  const auto connectedAt = lastSentAt;
  bool noFrameOnConnectLogged = false;
  VcamClientCounter clientCounter(state);
  while (running.load()) {
    if (!isVcamRawRunning(state)) {
      return;
    }
    if (peerClosed(client)) {
      return;
    }
    PreviewFrame frame;
    if (!previewFrames.copyLatestIfNew(lastSequence, frame)) {
      const auto now = std::chrono::steady_clock::now();
      if (!noFrameOnConnectLogged && sentFrames == 0u &&
          now - connectedAt >= std::chrono::seconds(2)) {
        noFrameOnConnectLogged = true;
#if defined(_WIN32)
        emitHelperEvent(
            "{\"type\":\"meeting_vcam_raw\",\"event\":\"no_frame_on_connect\"}");
#endif
      }
      if (!payload.empty() && now - lastSentAt >= kRawFrameHeartbeatInterval) {
        ++heartbeatSequence;
        writeU64Le(payload, 24u,
                   kRawFrameHeartbeatSequenceMask | heartbeatSequence);
        if (protocolVersion == RawFrameProtocolVersion::V2) {
          writeU64Le(payload, 32u, lastCaptureNs);
        }
        if (!sendAll(client, reinterpret_cast<const char *>(payload.data()), payload.size())) {
          return;
        }
        lastSentAt = now;
      } else if (payload.empty() &&
                 protocolVersion == RawFrameProtocolVersion::V2 &&
                 now - lastSentAt >= kRawFrameHeartbeatInterval) {
        ++heartbeatSequence;
        writeRawFrameKeepAlive(kRawFrameHeartbeatSequenceMask | heartbeatSequence,
                               lastCaptureNs, payload);
        if (!sendAll(client, reinterpret_cast<const char *>(payload.data()),
                     payload.size())) {
          return;
        }
        payload.clear();
        lastSentAt = now;
      }
      previewFrames.waitForNewFrame(lastSequence,
                                    now + kRawFrameHeartbeatInterval);
      continue;
    }
    lastSequence = frame.sequence;
    heartbeatSequence = frame.sequence;
    lastCaptureNs = frame.captureNs;
    const FrameGeometry delivered =
        writeRawFramePayload(frame, protocolVersion, payload);
    if (!sendAll(client, reinterpret_cast<const char *>(payload.data()), payload.size())) {
      return;
    }
    lastSentAt = std::chrono::steady_clock::now();
    ++sentFrames;
    if (sentFrames == 1u || sentFrames % 90u == 0u) {
      // width/height describe the record the client received. A portrait
      // program is delivered pillarboxed, so its own size is added as
      // source_*; a landscape program is sent as is and logs the same line as
      // before.
      std::string sourceGeometry;
      if (delivered.width != frame.width || delivered.height != frame.height) {
        sourceGeometry = ",\"source_width\":" + std::to_string(frame.width) +
                         ",\"source_height\":" + std::to_string(frame.height);
      }
      std::cout << "{\"type\":\"meeting_vcam_raw\",\"event\":\"frame_sent\",\"seq\":" << frame.sequence
                << ",\"width\":" << delivered.width
                << ",\"height\":" << delivered.height
                << sourceGeometry
                << ",\"sent_frames\":" << sentFrames
                << "}" << std::endl;
    }
  }
}

// Closes the client socket on every way out of handleClient. The disarmed
// (503) answer used to return without closing it: one leaked descriptor per
// retry of a virtual-camera client while the output is switched off.
struct ClientSocketCloser {
  int socketHandle;
  ~ClientSocketCloser() { closeSocketHandle(socketHandle); }
};

void handleClient(int client,
                  uint16_t port,
                  RawFrameStreamGeometry geometry,
                  PreviewFrameStore &previewFrames,
                  MeetingState &state,
                  std::atomic<bool> &running) {
  const ClientSocketCloser closeOnExit{client};
  configureClientSocket(client);
  const std::string request = readRequest(client);
  if (request.find("GET /stream.rgba ") != std::string::npos) {
    if (!isVcamRawRunning(state)) {
      const std::string response =
          "HTTP/1.1 503 Service Unavailable\r\n"
          "X-Broadify-Stream: disarmed\r\n"
          "Content-Length: 0\r\n"
          "Cache-Control: no-store\r\n"
          "Connection: close\r\n\r\n";
      (void)sendAll(client, response.c_str(), response.size());
      return;
    }
    std::cout << "{\"type\":\"meeting_vcam_raw\",\"event\":\"client_connected\",\"port\":" << port << "}" << std::endl;
    const bool clientAcceptsZeroKeepAlive =
        request.find("X-Broadify-Accepts: keepalive-v2") != std::string::npos ||
        request.find("x-broadify-accepts: keepalive-v2") != std::string::npos;
    const RawFrameProtocolVersion protocolVersion =
        clientAcceptsZeroKeepAlive ? RawFrameProtocolVersion::V2
                                   : RawFrameProtocolVersion::V1;
    streamFrames(client, geometry, protocolVersion, previewFrames,
                 state, running);
    std::cout << "{\"type\":\"meeting_vcam_raw\",\"event\":\"client_disconnected\",\"port\":" << port << "}" << std::endl;
  } else {
    const std::string response =
        "HTTP/1.1 404 Not Found\r\n"
        "Content-Length: 0\r\n"
        "Cache-Control: no-store\r\n"
        "Connection: close\r\n\r\n";
    (void)sendAll(client, response.c_str(), response.size());
  }
}

// Opens the listening socket of the raw-frame stream. A port that is still in
// use is tried again for kBindRetryWindow. Returns -1 when there is no
// listener; the reason has been reported then, unless the helper is shutting
// down.
int openRawFrameListener(uint16_t port, std::atomic<bool> &running) {
  const auto giveUpAt = std::chrono::steady_clock::now() + kBindRetryWindow;
  bool retryReported = false;
  while (true) {
    const int serverFd = static_cast<int>(socket(AF_INET, SOCK_STREAM, 0));
    if (serverFd < 0) {
      std::cout << "{\"type\":\"error\",\"code\":\"vcam_raw_socket_failed\",\"message\":\"Could not create VCam raw frame socket.\"}" << std::endl;
      return -1;
    }

    int opt = 1;
#if defined(_WIN32)
    setsockopt(serverFd, SOL_SOCKET, SO_EXCLUSIVEADDRUSE, reinterpret_cast<const char *>(&opt), sizeof(opt));
#else
    setsockopt(serverFd, SOL_SOCKET, SO_REUSEADDR, reinterpret_cast<const char *>(&opt), sizeof(opt));
#endif
    configureSocketForShutdownChecks(serverFd);

    sockaddr_in addr{};
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    addr.sin_port = htons(port);
    if (bind(serverFd, reinterpret_cast<sockaddr *>(&addr), sizeof(addr)) == 0 && listen(serverFd, 16) == 0) {
      return serverFd;
    }
    const int errorCode = lastSocketError();
    // A fresh socket per attempt: one that was bound but could not listen
    // cannot be bound again.
    closeSocketHandle(serverFd);
    if (!running.load()) {
      return -1;
    }
    if (std::chrono::steady_clock::now() < giveUpAt) {
      if (!retryReported) {
        retryReported = true;
        emitHelperEvent("{\"type\":\"meeting_vcam_raw\",\"event\":\"bind_retry\",\"port\":" + std::to_string(port) +
                        ",\"error_code\":" + std::to_string(errorCode) + "}");
      }
      std::this_thread::sleep_for(kBindRetryInterval);
      continue;
    }
    logRawSocketError("bind_listen", errorCode);
    emitHelperEvent("{\"type\":\"error\",\"code\":\"vcam_raw_bind_failed\",\"port\":" + std::to_string(port) +
                    ",\"message\":\"Could not bind VCam raw frame port.\"}");
    emitHelperEvent("{\"type\":\"meeting_vcam_raw\",\"event\":\"error\",\"code\":\"vcam_raw_bind_failed\",\"port\":" + std::to_string(port) +
                    ",\"error_code\":" + std::to_string(errorCode) + "}");
    return -1;
  }
}

}  // namespace

std::vector<bool> reapCompletedRawFrameWorkers(
    const std::vector<bool> &workerCompleted) {
  std::vector<bool> survivors;
  survivors.reserve(workerCompleted.size());
  for (bool completed : workerCompleted) {
    if (!completed) {
      survivors.push_back(false);
    }
  }
  return survivors;
}

void runRawFrameServer(uint16_t port,
                       RawFrameStreamGeometry geometry,
                       PreviewFrameStore &previewFrames,
                       MeetingState &state,
                       std::atomic<bool> &running,
                       const std::function<void()> &onBindSettled) {
  // Advertise what writeRawFramePayload delivers: a portrait program is sent
  // pillarboxed in 1920x1080, a landscape program unchanged.
  {
    const FrameGeometry output =
        vcamOutputGeometry(geometry.width, geometry.height);
    geometry.width = output.width;
    geometry.height = output.height;
  }
#if defined(_WIN32)
  WSADATA wsa;
  WSAStartup(MAKEWORD(2, 2), &wsa);
#endif

  const int serverFd = openRawFrameListener(port, running);
  if (onBindSettled) {
    onBindSettled();
  }
  if (serverFd < 0) {
    return;
  }

  std::cout << "{\"type\":\"meeting_vcam_raw\",\"event\":\"listening\",\"port\":" << port << "}" << std::endl;
#if defined(_WIN32)
  emitHelperEvent("{\"type\":\"output.vcam.raw.start\",\"port\":" +
                  std::to_string(port) + "}");
#endif

  std::vector<RawFrameWorker> workers;
  while (running.load()) {
    reapCompletedWorkers(workers);
    fd_set readSet;
    FD_ZERO(&readSet);
    FD_SET(serverFd, &readSet);
    timeval acceptTimeout{};
    acceptTimeout.tv_sec = 0;
    acceptTimeout.tv_usec = 250000;
    const int ready =
        select(serverFd + 1, &readSet, nullptr, nullptr, &acceptTimeout);
    if (ready == 0) {
      continue;
    }
    if (ready < 0) {
      logRawSocketError("accept_select", lastSocketError());
      continue;
    }
    sockaddr_in clientAddr{};
#if defined(_WIN32)
    int len = sizeof(clientAddr);
    int client = static_cast<int>(accept(serverFd, reinterpret_cast<sockaddr *>(&clientAddr), &len));
#else
    socklen_t len = sizeof(clientAddr);
    int client = accept(serverFd, reinterpret_cast<sockaddr *>(&clientAddr), &len);
#endif
    if (client < 0) {
      continue;
    }

    std::shared_ptr<std::atomic<bool>> completed =
        std::make_shared<std::atomic<bool>>(false);
    workers.push_back(RawFrameWorker{
        std::thread([client, port, geometry, &previewFrames, &state, &running,
                     completed]() {
          handleClient(client, port, geometry, previewFrames, state, running);
          completed->store(true, std::memory_order_release);
        }),
        completed});
  }

  closeSocketHandle(serverFd);
  for (RawFrameWorker &worker : workers) {
    if (worker.thread.joinable()) {
      worker.thread.join();
    }
  }
#if defined(_WIN32)
  WSACleanup();
  emitHelperEvent("{\"type\":\"output.vcam.raw.stop\",\"port\":" +
                  std::to_string(port) + "}");
#endif
}

}  // namespace broadify::meeting
