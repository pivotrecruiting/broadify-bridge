#include "lab/camera_lab.h"

#if defined(_WIN32)

#include "util/path_utf8.h"

#include <windows.h>
#include <mfapi.h>
#include <mfidl.h>
#include <mferror.h>
#include <mfreadwrite.h>
#include <wrl/client.h>

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <mutex>

namespace broadify::meeting {
namespace {

using Microsoft::WRL::ComPtr;

constexpr std::chrono::milliseconds kFlushTimeout{2000};

// Asynchronous reader callback: hands the answer to the last ReadSample and
// the end of a flush to the probe thread.
class ReadAnswerCallback final : public IMFSourceReaderCallback {
 public:
  STDMETHODIMP QueryInterface(REFIID riid, void **object) override {
    if (object == nullptr) {
      return E_POINTER;
    }
    if (riid == __uuidof(IUnknown) || riid == __uuidof(IMFSourceReaderCallback)) {
      *object = static_cast<IMFSourceReaderCallback *>(this);
      AddRef();
      return S_OK;
    }
    *object = nullptr;
    return E_NOINTERFACE;
  }
  STDMETHODIMP_(ULONG) AddRef() override { return ++references_; }
  STDMETHODIMP_(ULONG) Release() override {
    const ULONG remaining = --references_;
    if (remaining == 0) {
      delete this;
    }
    return remaining;
  }
  STDMETHODIMP OnReadSample(HRESULT status, DWORD, DWORD flags, LONGLONG,
                            IMFSample *sample) override {
    std::lock_guard<std::mutex> lock(mutex_);
    answered_ = true;
    status_ = FAILED(status)                                ? status
              : (flags & MF_SOURCE_READERF_ERROR) != 0      ? E_FAIL
              : (flags & MF_SOURCE_READERF_ENDOFSTREAM) != 0 ? MF_E_END_OF_STREAM
                                                             : S_OK;
    gotSample_ = sample != nullptr;
    changed_.notify_all();
    return S_OK;
  }
  STDMETHODIMP OnFlush(DWORD) override {
    std::lock_guard<std::mutex> lock(mutex_);
    flushed_ = true;
    changed_.notify_all();
    return S_OK;
  }
  STDMETHODIMP OnEvent(DWORD, IMFMediaEvent *) override { return S_OK; }

  // The answer to the read issued last; false when none came by `deadline`.
  bool waitForAnswer(std::chrono::steady_clock::time_point deadline, HRESULT &status,
                     bool &gotSample) {
    std::unique_lock<std::mutex> lock(mutex_);
    if (!changed_.wait_until(lock, deadline, [this] { return answered_; })) {
      return false;
    }
    answered_ = false;
    status = status_;
    gotSample = gotSample_;
    return true;
  }

  void waitForFlush() {
    std::unique_lock<std::mutex> lock(mutex_);
    (void)changed_.wait_for(lock, kFlushTimeout, [this] { return flushed_; });
  }

 private:
  ~ReadAnswerCallback() = default;  // COM-refcounted: delete only via Release().

  std::atomic<ULONG> references_{1};
  std::mutex mutex_;
  std::condition_variable changed_;
  bool answered_ = false;
  HRESULT status_ = S_OK;
  bool gotSample_ = false;
  bool flushed_ = false;
};

// A second source and reader on a device whose session runs in this
// process, with the reader's native media type (no format request), and
// one frame read from it.
CameraLabSecondReader openSecondReaderNow(const std::string &symbolicLink,
                                          std::chrono::milliseconds firstFrameTimeout) {
  CameraLabSecondReader result;
  const HRESULT com = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  const bool comInitialized = com == S_OK || com == S_FALSE;
  const bool mfStarted = SUCCEEDED(MFStartup(MF_VERSION));
  {
    const auto openedAt = std::chrono::steady_clock::now();
    ComPtr<IMFAttributes> sourceAttributes;
    HRESULT hr = MFCreateAttributes(&sourceAttributes, 2);
    if (SUCCEEDED(hr)) {
      hr = sourceAttributes->SetGUID(MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE,
                                     MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE_VIDCAP_GUID);
    }
    if (SUCCEEDED(hr)) {
      hr = sourceAttributes->SetString(MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE_VIDCAP_SYMBOLIC_LINK,
                                       utf8ToWide(symbolicLink).c_str());
    }
    ComPtr<IMFMediaSource> source;
    if (SUCCEEDED(hr)) {
      hr = MFCreateDeviceSource(sourceAttributes.Get(), &source);
    }
    result.sourceHr = static_cast<uint32_t>(hr);
    if (SUCCEEDED(hr)) {
      ComPtr<ReadAnswerCallback> callback;
      callback.Attach(new ReadAnswerCallback());
      ComPtr<IMFAttributes> readerAttributes;
      hr = MFCreateAttributes(&readerAttributes, 1);
      if (SUCCEEDED(hr)) {
        hr = readerAttributes->SetUnknown(MF_SOURCE_READER_ASYNC_CALLBACK,
                                          static_cast<IMFSourceReaderCallback *>(callback.Get()));
      }
      ComPtr<IMFSourceReader> reader;
      if (SUCCEEDED(hr)) {
        hr = MFCreateSourceReaderFromMediaSource(source.Get(), readerAttributes.Get(), &reader);
      }
      result.readerHr = static_cast<uint32_t>(hr);
      if (SUCCEEDED(hr)) {
        const auto deadline = openedAt + firstFrameTimeout;
        for (;;) {
          HRESULT status = HRESULT_FROM_WIN32(ERROR_TIMEOUT);
          bool gotSample = false;
          if (std::chrono::steady_clock::now() < deadline) {
            status = reader->ReadSample(MF_SOURCE_READER_FIRST_VIDEO_STREAM, 0, nullptr, nullptr,
                                        nullptr, nullptr);
            if (SUCCEEDED(status) && !callback->waitForAnswer(deadline, status, gotSample)) {
              status = HRESULT_FROM_WIN32(ERROR_TIMEOUT);
            }
          }
          result.readHr = static_cast<uint32_t>(status);
          if (gotSample) {
            result.firstFrameMs = static_cast<int64_t>(
                std::chrono::duration_cast<std::chrono::milliseconds>(
                    std::chrono::steady_clock::now() - openedAt)
                    .count());
          }
          // A successful answer without a sample is a stream tick: read again.
          if (FAILED(status) || gotSample) {
            break;
          }
        }
        if (SUCCEEDED(reader->Flush(MF_SOURCE_READER_ALL_STREAMS))) {
          callback->waitForFlush();
        }
      }
      source->Shutdown();
    }
  }
  if (mfStarted) {
    MFShutdown();
  }
  if (comInitialized) {
    CoUninitialize();
  }
  return result;
}

class MediaFoundationCameraLabProbes final : public CameraLabProbes {
 public:
  bool canOpenSecondReader() const override { return true; }

  std::future<CameraLabSecondReader> openSecondReader(
      const CameraInfo &camera, std::chrono::milliseconds firstFrameTimeout) override {
    // The stable key of a Media Foundation camera is its symbolic link.
    const std::string symbolicLink = camera.cameraId;
    return std::async(std::launch::async, [symbolicLink, firstFrameTimeout] {
      return openSecondReaderNow(symbolicLink, firstFrameTimeout);
    });
  }
};

}  // namespace

std::unique_ptr<CameraLabProbes> createCameraLabProbes() {
  return std::make_unique<MediaFoundationCameraLabProbes>();
}

}  // namespace broadify::meeting

#endif
