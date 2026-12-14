#include "capture/camera_open_jobs.h"

#include "util/json_utils.h"

#include <sstream>
#include <utility>

namespace broadify::meeting {

namespace {

int64_t elapsedMs(std::chrono::steady_clock::time_point since,
                  std::chrono::steady_clock::time_point now) {
  return std::chrono::duration_cast<std::chrono::milliseconds>(now - since).count();
}

}  // namespace

const char *cameraOpenJobStateName(CameraOpenJobState state) {
  switch (state) {
    case CameraOpenJobState::Queued:
      return "queued";
    case CameraOpenJobState::Running:
      return "running";
    case CameraOpenJobState::Done:
      return "done";
    case CameraOpenJobState::Failed:
      return "failed";
    case CameraOpenJobState::Replaced:
      return "replaced";
  }
  return "queued";
}

CameraOpenJobs::~CameraOpenJobs() {
  std::thread worker;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    shutdown_ = true;
    const auto now = Clock::now();
    for (const uint64_t id : queue_) {
      Job &job = jobs_.at(id);
      job.outcome = job.whenStopped;
      endLocked(job, CameraOpenJobState::Failed, now);
    }
    queue_.clear();
    worker = std::move(worker_);
    changed_.notify_all();
  }
  if (worker.joinable()) {
    worker.join();
  }
}

CameraOpenJobStatus CameraOpenJobs::submit(Request request) {
  std::lock_guard<std::mutex> lock(mutex_);
  const auto now = Clock::now();
  Job job;
  job.id = ++nextId_;
  job.method = std::move(request.method);
  job.key = std::move(request.key);
  job.target = std::move(request.target);
  job.work = std::move(request.work);
  job.whenStopped = std::move(request.whenStopped);
  job.submittedAt = now;

  // One pending job per key: the new one takes the place of a queued one, and
  // of the one whose call runs (that call cannot be taken back; its outcome is
  // not reported, and the new job runs once it has returned).
  for (auto queued = queue_.begin(); queued != queue_.end();) {
    Job &pending = jobs_.at(*queued);
    if (pending.key == job.key) {
      pending.replacedBy = job.id;
      endLocked(pending, CameraOpenJobState::Replaced, now);
      queued = queue_.erase(queued);
    } else {
      ++queued;
    }
  }
  if (runningId_ != 0u) {
    Job &running = jobs_.at(runningId_);
    if (running.key == job.key && running.state == CameraOpenJobState::Running) {
      running.replacedBy = job.id;
      running.state = CameraOpenJobState::Replaced;
    }
  }

  const uint64_t id = job.id;
  queue_.push_back(id);
  const auto entry = jobs_.emplace(id, std::move(job)).first;
  if (!worker_.joinable()) {
    worker_ = std::thread([this] { runWorker(); });
  }
  changed_.notify_all();
  return statusLocked(entry->second, now);
}

std::optional<CameraOpenJobStatus> CameraOpenJobs::status(uint64_t id) const {
  std::lock_guard<std::mutex> lock(mutex_);
  const auto job = jobs_.find(id);
  if (job == jobs_.end()) {
    return std::nullopt;
  }
  return statusLocked(job->second, Clock::now());
}

std::vector<CameraOpenJobStatus> CameraOpenJobs::shown() const {
  std::lock_guard<std::mutex> lock(mutex_);
  const auto now = Clock::now();
  std::vector<CameraOpenJobStatus> result;
  for (const auto &entry : jobs_) {
    const Job &job = entry.second;
    if (!job.endedAt || now - *job.endedAt <= kShownAfterEnd) {
      result.push_back(statusLocked(job, now));
    }
  }
  return result;
}

void CameraOpenJobs::stop() {
  std::lock_guard<std::mutex> lock(mutex_);
  ++stopEpoch_;
  const auto now = Clock::now();
  for (const uint64_t id : queue_) {
    Job &job = jobs_.at(id);
    job.outcome = job.whenStopped;
    endLocked(job, CameraOpenJobState::Failed, now);
  }
  queue_.clear();
  changed_.notify_all();
}

bool CameraOpenJobs::idle() const {
  std::lock_guard<std::mutex> lock(mutex_);
  return queue_.empty() && runningId_ == 0u;
}

bool CameraOpenJobs::waitIdle(std::chrono::milliseconds timeout) const {
  std::unique_lock<std::mutex> lock(mutex_);
  return changed_.wait_for(lock, timeout,
                           [this] { return queue_.empty() && runningId_ == 0u; });
}

std::unique_lock<std::mutex> CameraOpenJobs::exclusive() {
  return std::unique_lock<std::mutex>(runMutex_);
}

CameraOpenJobStatus CameraOpenJobs::statusLocked(const Job &job, Clock::time_point now) const {
  CameraOpenJobStatus status;
  status.id = job.id;
  status.method = job.method;
  status.state = job.state;
  status.replacedBy = job.replacedBy;
  status.ageMs = elapsedMs(job.submittedAt, now);
  status.runMs = job.startedAt ? elapsedMs(*job.startedAt, job.endedAt.value_or(now)) : -1;
  status.target = job.target;
  status.outcome = job.outcome;
  return status;
}

// The job ended: its state, and its place among the finished jobs that are
// kept. Caller holds mutex_.
void CameraOpenJobs::endLocked(Job &job, CameraOpenJobState state, Clock::time_point now) {
  job.state = state;
  job.endedAt = now;
  job.work = nullptr;
  finished_.push_back(job.id);
  while (finished_.size() > kKeptFinished) {
    jobs_.erase(finished_.front());
    finished_.pop_front();
  }
}

void CameraOpenJobs::runWorker() {
  while (true) {
    uint64_t id = 0;
    uint64_t epoch = 0;
    Work work;
    {
      std::unique_lock<std::mutex> lock(mutex_);
      changed_.wait(lock, [this] { return shutdown_ || !queue_.empty(); });
      if (shutdown_) {
        return;
      }
      id = queue_.front();
      queue_.pop_front();
      Job &job = jobs_.at(id);
      job.state = CameraOpenJobState::Running;
      job.startedAt = Clock::now();
      runningId_ = id;
      epoch = stopEpoch_;
      work = job.work;
      changed_.notify_all();
    }
    CameraOpenOutcome outcome;
    {
      std::lock_guard<std::mutex> run(runMutex_);
      const CameraOpenRun context([this, epoch] {
        std::lock_guard<std::mutex> lock(mutex_);
        return stopEpoch_ != epoch;
      });
      outcome = work(context);
    }
    {
      std::lock_guard<std::mutex> lock(mutex_);
      Job &job = jobs_.at(id);
      runningId_ = 0;
      if (job.state == CameraOpenJobState::Replaced) {
        // A newer job took its place while its call ran.
        endLocked(job, CameraOpenJobState::Replaced, Clock::now());
      } else {
        job.outcome = std::move(outcome);
        endLocked(job, job.outcome.ok ? CameraOpenJobState::Done : CameraOpenJobState::Failed,
                  Clock::now());
      }
      changed_.notify_all();
    }
  }
}

std::string cameraOpenJobJson(const CameraOpenJobStatus &job) {
  std::ostringstream json;
  json << "{\"job\":" << job.id << ",\"method\":\"" << jsonEscape(job.method)
       << "\",\"state\":\"" << cameraOpenJobStateName(job.state) << "\",\"age_ms\":" << job.ageMs;
  if (job.runMs >= 0) {
    json << ",\"run_ms\":" << job.runMs;
  }
  if (!job.target.empty()) {
    json << "," << job.target;
  }
  if (job.state == CameraOpenJobState::Replaced) {
    json << ",\"replaced_by\":" << job.replacedBy;
  } else if (job.state == CameraOpenJobState::Done) {
    json << ",\"result\":" << (job.outcome.result.empty() ? "{}" : job.outcome.result);
  } else if (job.state == CameraOpenJobState::Failed) {
    json << ",\"error\":{\"code\":\"" << jsonEscape(job.outcome.errorCode)
         << "\",\"message\":\"" << jsonEscape(job.outcome.errorMessage) << "\"}";
  }
  json << "}";
  return json.str();
}

std::string cameraOpenJobsJson(const std::vector<CameraOpenJobStatus> &jobs) {
  std::string json = "[";
  for (size_t index = 0; index < jobs.size(); ++index) {
    json += (index ? "," : "") + cameraOpenJobJson(jobs[index]);
  }
  return json + "]";
}

}  // namespace broadify::meeting
