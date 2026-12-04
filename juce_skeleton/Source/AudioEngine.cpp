#include "AudioEngine.h"
#include <fstream>
#include <cmath>
#include <algorithm>
#include <cstdlib>
#include <thread>
#include <chrono>
#include <sstream>
#include <functional>

#if USE_JUCE
namespace {
    // -1.0 dBFS soft-limiter ceiling, shared by the recorder callback and the
    // gain-reduction meter. 10^(-1/20).
    constexpr float kInputLimiterCeiling = 0.89125f;
    // Peak gain reduction (returned as a POSITIVE dB amount) that the tanh soft
    // limiter applies to a signal whose pre-limiter peak magnitude is prePeak.
    // 0 below the knee. Mirrors data[i] = ceiling * tanh(data[i] / ceiling).
    inline float limiterGrDb(float prePeak)
    {
        if (prePeak <= 1.0e-6f) return 0.0f;
        const float post = kInputLimiterCeiling * std::tanh(prePeak / kInputLimiterCeiling);
        const float ratio = post / prePeak;      // (0,1]
        return ratio >= 1.0f ? 0.0f : -20.0f * std::log10(ratio);
    }

    // ---- Count-in metronome click (Phase 6 Stage 2) ---------------------------
    constexpr double kClickSeconds = 0.05;   // burst length; must stay under one beat
    constexpr double kClickDecay   = 0.012;  // exponential decay time constant
    constexpr double kAccentHz     = 1568.0; // downbeat (bar start)
    constexpr double kBeatHz       = 784.0;  // other beats, an octave below the accent
    constexpr float  kClickLevel   = 0.5f;

    // A click, not a beep: a short sine burst under an exponential decay. Rendered once
    // per device open (see MetronomeClick::audioDeviceAboutToStart).
    void buildClickWave(std::vector<float>& dest, double sr, double freqHz)
    {
        const int len = juce::jmax(1, (int) std::round(sr * kClickSeconds));
        dest.assign((size_t) len, 0.0f);
        for (int i = 0; i < len; ++i)
        {
            const double t = i / sr;
            dest[(size_t) i] = (float) (std::sin(juce::MathConstants<double>::twoPi * freqHz * t)
                                        * std::exp(-t / kClickDecay));
        }
    }
}

void MetronomeClick::audioDeviceAboutToStart(juce::AudioIODevice* device)
{
    // A rate change invalidates both the rendered clicks and the beat grid; a count-in
    // cannot survive it meaningfully, so drop it rather than click at the wrong tempo.
    active.store(false);
    const double sr = device != nullptr ? device->getCurrentSampleRate() : 44100.0;
    deviceSampleRate.store(sr > 0.0 ? sr : 44100.0);
    buildClickWave(accentWave, deviceSampleRate.load(), kAccentHz);
    buildClickWave(normalWave, deviceSampleRate.load(), kBeatHz);
}

void MetronomeClick::start(double bpm, int beats)
{
    const double sr = deviceSampleRate.load();
    if (sr <= 0.0 || bpm <= 0.0 || beats <= 0) return;
    // The UI already refuses a count-in without a project BPM; this only keeps a wild
    // value from producing a beat shorter than the click itself.
    const double safeBpm = juce::jlimit(20.0, 300.0, bpm);
    samplesPerBeat.store((juce::int64) std::llround(sr * 60.0 / safeBpm));
    beatCount.store(beats);
    pendingReset.store(true);
    active.store(true); // last: publishes everything above to the audio thread
}

void MetronomeClick::audioDeviceIOCallbackWithContext(const float* const*, int,
    float* const* output, int numOutputs, int numSamples, const juce::AudioIODeviceCallbackContext&)
{
    // AudioDeviceManager hands secondary callbacks an UNCLEARED scratch buffer, and it is
    // summed into the mix. Anything left untouched here is full-scale garbage — the same
    // trap documented in InputRecorder's callback.
    if (output == nullptr) return;
    for (int ch = 0; ch < numOutputs; ++ch)
        if (output[ch] != nullptr)
            juce::FloatVectorOperations::clear(output[ch], numSamples);

    if (!active.load()) return;
    const juce::int64 period = samplesPerBeat.load();
    const int totalBeats = beatCount.load();
    if (period <= 0 || totalBeats <= 0) { active.store(false); return; }
    if (pendingReset.exchange(false)) playPosition = 0;

    juce::int64 pos = playPosition;
    for (int i = 0; i < numSamples; ++i, ++pos)
    {
        const juce::int64 beatIndex = pos / period;
        // Ends exactly on the downbeat AFTER the last click — the instant the recorder
        // is meant to start, so the click never bleeds into the take's first beat.
        if (beatIndex >= totalBeats) { active.store(false); break; }
        const std::vector<float>& wave = (beatIndex == 0) ? accentWave : normalWave;
        const juce::int64 offset = pos - beatIndex * period;
        if (offset >= (juce::int64) wave.size()) continue;
        const float s = wave[(size_t) offset] * kClickLevel;
        for (int ch = 0; ch < numOutputs; ++ch)
            if (output[ch] != nullptr) output[ch][i] += s;
    }
    playPosition = pos;
}

bool InputRecorder::start(const juce::File& file, double sr, int inputChannel, bool stereo,
                          float gain, bool monitor, bool limiter)
{
    stop();
    file.deleteFile();
    auto stream = file.createOutputStream();
    if (!stream) return false;
    juce::WavAudioFormat wav;
    auto* rawWriter = wav.createWriterFor(stream.release(), sr, stereo ? 2u : 1u, 24, {}, 0);
    if (!rawWriter) return false;
    {
        std::lock_guard<std::mutex> lock(writerMutex);
        threadedWriter = std::make_unique<juce::AudioFormatWriter::ThreadedWriter>(
            rawWriter, writerThread, 32768);
        recordingFile = file;
        configureInput(inputChannel, stereo);
        const float clampedGain = juce::jlimit(0.1f, 4.0f, gain);
        inputGain.store(clampedGain);
        currentInputGain = clampedGain;
        monitoring = monitor;
        limiterOn = limiter;
        recordingSampleRate.store(sr > 0 ? sr : 44100.0);
        samplesWritten = 0;
        level = 0.0f;
        peakRead = 0;
        peakWrite = 0;
        recording = true;
    }
    return true;
}

void InputRecorder::stop()
{
    recording = false;
    std::lock_guard<std::mutex> lock(writerMutex);
    threadedWriter.reset();
}

void InputRecorder::cancel()
{
    stop();
    recordingFile.deleteFile();
}

void InputRecorder::audioDeviceIOCallbackWithContext(const float* const* input, int numInputs,
    float* const* output, int numOutputs, int numSamples, const juce::AudioIODeviceCallbackContext&)
{
    // AudioDeviceManager does not clear the temporary output buffer supplied to
    // secondary callbacks. This recorder contributes silence unless monitoring is
    // enabled, so always initialise its entire output contribution. Leaving this
    // memory untouched produces a persistent full-scale buzz that is then summed
    // with normal playback.
    if (output != nullptr)
        for (int ch = 0; ch < numOutputs; ++ch)
            if (output[ch] != nullptr)
                juce::FloatVectorOperations::clear(output[ch], numSamples);

    if (input == nullptr || numInputs <= 0) return;
    const int selectedChannel = channel.load();
    const int selectedChannelCount = channelCount.load();
    int primaryChannel = -1;
    if (selectedChannel < numInputs && input[selectedChannel] != nullptr)
        primaryChannel = selectedChannel;
    else
        for (int ch = 0; ch < numInputs; ++ch)
            if (input[ch] != nullptr) { primaryChannel = ch; break; }
    if (primaryChannel < 0) return;

    auto sourceForOutput = [&](int outputChannel) -> const float*
    {
        const int requested = selectedChannel + outputChannel;
        // Mono devices can still be requested as Stereo by a saved setting. JUCE
        // exposes the unavailable channel as nullptr; duplicate the first valid
        // input instead of dereferencing it and crashing with 0xC0000005.
        return requested < numInputs && input[requested] != nullptr
            ? input[requested]
            : input[primaryChannel];
    };
    if (!recording.load())
    {
        float idlePeak = 0.0f;
        const float meterGain = inputGain.load();
        for (int ch = 0; ch < selectedChannelCount; ++ch)
        {
            const float* source = sourceForOutput(ch);
            for (int i = 0; i < numSamples; ++i)
                idlePeak = juce::jmax(idlePeak, std::abs(source[i] * meterGain));
        }
        level = juce::jmax(idlePeak, level.load() * 0.82f);
        // Prospective GR: how much the limiter WOULD reduce the current input at
        // this gain, so the meter helps set gain before the take starts.
        const float idleGr = limiterOn ? limiterGrDb(idlePeak) : 0.0f;
        gainReduction = juce::jmax(idleGr, gainReduction.load() * 0.82f);
        return;
    }
    juce::AudioBuffer<float> block(selectedChannelCount, numSamples);
    float peak = 0.0f;
    float prePeak = 0.0f;   // peak magnitude BEFORE the limiter (post input-gain)
    float blockMin = 0.0f;
    float blockMax = 0.0f;
    const float targetInputGain = inputGain.load();
    // Soft-clip limiter with a true -1.0 dBFS ceiling. c*tanh(x/c) has unity
    // slope at low level (transparent, no makeup boost) and asymptotes to c,
    // so the output can never exceed the ceiling no matter how hot the input
    // gain drives it. The previous `tanh(x*1.18)/tanh(1.18)*c` form added a
    // ~+2.1 dB low-level boost and overshot the ceiling to +0.65 dBFS.
    const float ceiling = kInputLimiterCeiling; // 10^(-1/20) = -1.0 dBFS
    const bool monoInput = selectedChannelCount == 1;
    for (int ch = 0; ch < selectedChannelCount; ++ch)
    {
        block.copyFrom(ch, 0, sourceForOutput(ch), numSamples);
        // Ramp over one device block so a live slider move cannot introduce a
        // discontinuity/click in the recorded or monitored signal.
        block.applyGainRamp(ch, 0, numSamples, currentInputGain, targetInputGain);
        float* data = block.getWritePointer(ch);
        for (int i = 0; i < numSamples; ++i)
        {
            const float preLimit = std::abs(data[i]);
            if (limiterOn) data[i] = ceiling * std::tanh(data[i] / ceiling);
            prePeak = juce::jmax(prePeak, preLimit);
            peak = juce::jmax(peak, std::abs(data[i]));
            blockMin = juce::jmin(blockMin, data[i]);
            blockMax = juce::jmax(blockMax, data[i]);
            if (monitoring && output != nullptr)
            {
                if (monoInput)
                {
                    // Mono take → feed EVERY output channel so the monitor is
                    // centered, not stuck on the left (matches the dual-mono
                    // playback of finished mono takes).
                    for (int oc = 0; oc < numOutputs; ++oc)
                        if (output[oc] != nullptr) output[oc][i] += data[i];
                }
                else if (ch < numOutputs && output[ch] != nullptr)
                {
                    output[ch][i] += data[i];
                }
            }
        }
    }
    currentInputGain = targetInputGain;
    level = juce::jmax(peak, level.load() * 0.82f);
    const float gr = limiterOn ? limiterGrDb(prePeak) : 0.0f;
    gainReduction = juce::jmax(gr, gainReduction.load() * 0.82f);
    std::lock_guard<std::mutex> lock(writerMutex);
    if (threadedWriter && recording.load())
    {
        threadedWriter->write(block.getArrayOfReadPointers(), numSamples);
        const auto endSample = samplesWritten.fetch_add(numSamples) + numSamples;
        const auto write = peakWrite.load(std::memory_order_relaxed);
        const auto next = (write + 1) % peakCapacity;
        if (next != peakRead.load(std::memory_order_acquire))
        {
            peakRing[write] = { endSample, blockMin, blockMax };
            peakWrite.store(next, std::memory_order_release);
        }
    }
}

std::vector<InputRecorder::PeakPoint> InputRecorder::drainPeaks()
{
    std::vector<PeakPoint> result;
    auto read = peakRead.load(std::memory_order_relaxed);
    const auto write = peakWrite.load(std::memory_order_acquire);
    while (read != write)
    {
        result.push_back(peakRing[read]);
        read = (read + 1) % peakCapacity;
    }
    peakRead.store(read, std::memory_order_release);
    return result;
}
#endif

AudioEngine::AudioEngine()
{
#if USE_JUCE
    formatManager.registerBasicFormats();
    loopSource = std::make_unique<LoopAudioSource>(&mixerSource,
        [this](double seconds, double sr) { rewindTracksForLoop(seconds, sr); });
    masterGainSource = std::make_unique<GainAudioSource>(loopSource.get(), false);
    masterEffectsSource = std::make_unique<MasterEffectsAudioSource>(masterGainSource.get());
    sourcePlayer.setSource(masterEffectsSource.get());
#endif
    loaderThread = std::thread(&AudioEngine::loaderLoop, this);
}

AudioEngine::~AudioEngine()
{
    // Stop the loader before tearing down the JUCE graph — a job mid-install
    // touches mixerSource/juceTracks.
    {
        std::lock_guard<std::mutex> ql(loadMutex);
        loaderExit = true;
        loadQueue.clear();
    }
    loadCv.notify_all();
    if (loaderThread.joinable()) loaderThread.join();

#if USE_JUCE
    inputRecorder.stop();
    metronome.stop();
    for (auto* type : deviceManager.getAvailableDeviceTypes())
        if (type != nullptr) type->removeListener(this);
    deviceManager.removeAudioCallback(&metronome);
    deviceManager.removeAudioCallback(&inputRecorder);
    deviceManager.removeAudioCallback(&sourcePlayer);
    sourcePlayer.setSource(nullptr);
    masterEffectsSource.reset();
    masterGainSource.reset();
    loopSource.reset();
    mixerSource.removeAllInputs();
    juceTracks.clear();
#endif
}

void AudioEngine::init(int sr)
{
    // Main.cpp opens the device before starting the WebSocket server. The renderer
    // also sends a legacy "init" command immediately after connecting; treating it
    // as a second device initialisation can register callbacks twice, and when the
    // server is brought up early it can even race the first initialisation
    // (AudioDeviceManager access violation 0xC0000005).
    if (initialized.exchange(true))
        return;

    {
        std::lock_guard<std::mutex> lock(engineMutex);
        sampleRate = sr;
    }
    LOG_DBG << "[AudioEngine] Initialized with sample rate: " << sampleRate << std::endl;

#if USE_JUCE
    // Open output first. Requiring a default input here makes the entire device
    // initialisation fail on machines with no enabled/default recording endpoint,
    // which also leaves playback silent. Device Setup opens the selected input
    // later via setAudioInput() while preserving this output.
    juce::String err = deviceManager.initialiseWithDefaultDevices(0, 2);
    if (err.isEmpty())
    {
        // Hear about hot-plugs on every backend, so setAudioInput can tell a genuinely
        // warm input device from one whose USB cable was pulled (see audioDeviceListChanged).
        for (auto* type : deviceManager.getAvailableDeviceTypes())
            if (type != nullptr) { type->addListener(this); ++deviceListenerCount; }
        LOG_DBG << "[AudioEngine] Device change listener attached to " << deviceListenerCount
                << " device type(s)." << std::endl;

        deviceManager.addAudioCallback(&sourcePlayer);
        deviceManager.addAudioCallback(&inputRecorder);
        deviceManager.addAudioCallback(&metronome);
        if (auto* currentDevice = deviceManager.getCurrentAudioDevice())
        {
            {
                std::lock_guard<std::mutex> lock(engineMutex);
                sampleRate = currentDevice->getCurrentSampleRate();
            }
            LOG_DBG << "[AudioEngine] JUCE audio device opened successfully. Sample Rate: " << sampleRate 
                      << ", Buffer Size: " << currentDevice->getCurrentBufferSizeSamples() << std::endl;
        }
    }
    else
    {
        std::cerr << "[AudioEngine] Failed to open audio device: " << err.toStdString() << std::endl;
    }
#endif
}

void AudioEngine::play()
{
    std::lock_guard<std::mutex> lock(engineMutex);

#if USE_JUCE
    if (!loopEnabled && !juceTracks.empty() && juceTracks[0]->getLengthSeconds() > 0.0
        && playheadSeconds >= juceTracks[0]->getLengthSeconds() - 0.001)
    {
        playheadSeconds = 0.0;
    }
#endif

    playing = true;
    LOG_DBG << "[AudioEngine] Playback started" << std::endl;

#if USE_JUCE
    // Re-align every track to the shared playhead before starting. Each track owns an
    // independent AudioTransportSource (+ SoundTouch), so repeated play/stop (or
    // pause/resume) can leave them at subtly different positions and drift apart over
    // time. setPosition() snaps them all to the same sample and clears each SoundTouch
    // residual (via setNextReadPosition), guaranteeing sample-aligned restarts.
    for (auto& track : juceTracks)
    {
        if (track->transportSource)
        {
            track->transportSource->setPosition(playheadSeconds);
            track->transportSource->start();
        }
    }

    // Hand the loop source the playhead this pass starts from, then let it wrap. A
    // playhead sitting past the loop end needs no special case: the first block finds
    // zero distance to the boundary and rewinds immediately.
    if (loopSource)
    {
        loopSource->setPosition(playheadSeconds);
        loopSource->setRunning(true);
    }

    // Arm the master fade for this playback pass from the current playhead.
    if (masterEffectsSource && !juceTracks.empty())
    {
        double sr = sampleRate > 0 ? sampleRate : 44100.0;
        configureMasterFade(juceTracks[0]->getLengthSeconds(), sr);
        masterEffectsSource->setFadePosition((juce::int64)(playheadSeconds * sr));
        masterEffectsSource->setFadeActive(true);
    }
#endif
}

void AudioEngine::pause()
{
    std::lock_guard<std::mutex> lock(engineMutex);
    playing = false;

#if USE_JUCE
    if (!juceTracks.empty() && juceTracks[0]->transportSource)
    {
        playheadSeconds = juceTracks[0]->transportSource->getCurrentPosition();
    }
    for (auto& track : juceTracks)
    {
        if (track->transportSource) track->transportSource->stop();
    }
    if (loopSource)
    {
        loopSource->setRunning(false);
        loopSource->setPosition(playheadSeconds);
    }
    if (masterEffectsSource) masterEffectsSource->setFadeActive(false);
#endif

    LOG_DBG << "[AudioEngine] Playback paused at " << playheadSeconds << "s" << std::endl;
}

void AudioEngine::stop()
{
    std::lock_guard<std::mutex> lock(engineMutex);
    playing = false;
    playheadSeconds = 0.0;
    LOG_DBG << "[AudioEngine] Playback stopped" << std::endl;

#if USE_JUCE
    for (auto& track : juceTracks)
    {
        if (track->transportSource)
        {
            track->transportSource->stop();
            track->transportSource->setPosition(0.0);
        }
    }
    if (loopSource)
    {
        loopSource->setRunning(false);
        loopSource->setPosition(0.0);
    }
    if (masterEffectsSource) masterEffectsSource->setFadeActive(false);
#endif
}

void AudioEngine::seek(double positionSeconds)
{
    std::lock_guard<std::mutex> lock(engineMutex);
    // Never let the playhead go negative — a below-zero position parked here would
    // be echoed back by the 100ms position broadcast and stall the UI playbar at 0.
    // (The JS bridge already clamps before sending; this is defense in depth.)
    playheadSeconds = juce::jmax(0.0, positionSeconds);
    LOG_DBG << "[AudioEngine] Seek to: " << playheadSeconds << "s" << std::endl;

#if USE_JUCE
    for (auto& track : juceTracks)
    {
        if (track->transportSource)
        {
            track->transportSource->setPosition(positionSeconds);
        }
    }
    if (loopSource) loopSource->setPosition(positionSeconds);
    if (playing && masterEffectsSource)
    {
        double sr = sampleRate > 0 ? sampleRate : 44100.0;
        masterEffectsSource->setFadePosition((juce::int64)(positionSeconds * sr));
    }
#endif
}

void AudioEngine::setLoop(bool enabled)
{
    std::lock_guard<std::mutex> lock(engineMutex);
    loopEnabled = enabled;

#if USE_JUCE
    for (auto& track : juceTracks)
    {
        track->setLooping(loopEnabled);
    }
    if (masterEffectsSource) masterEffectsSource->setFadeLooping(loopEnabled);
#endif

    LOG_DBG << "[AudioEngine] Loop " << (loopEnabled ? "enabled" : "disabled") << std::endl;
}

void AudioEngine::setLoopRange(double startSeconds, double endSeconds, bool enabled)
{
    std::lock_guard<std::mutex> lock(engineMutex);

#if USE_JUCE
    if (loopSource)
    {
        // Resync the loop source's position from the live transport before arming it.
        // While the range is off, nothing advances that position — and JS only sends a
        // seek when the playhead is OUTSIDE the region, so turning Repeat on while
        // playing INSIDE it (the common case) would otherwise arm the loop with a
        // position left over from the last play/seek and wrap at the wrong moment.
        if (playing && !juceTracks.empty() && juceTracks[0]->transportSource)
            loopSource->setPosition(juceTracks[0]->getCurrentPositionSeconds());

        loopSource->setRange(startSeconds, endSeconds, enabled);
    }
#endif

    LOG_DBG << "[AudioEngine] Loop range " << (enabled ? "enabled" : "disabled")
              << ": " << startSeconds << "s - " << endSeconds << "s" << std::endl;
}

#if USE_JUCE
void AudioEngine::rewindTracksForLoop(double timelineSeconds, double outputSampleRate)
{
    // AUDIO THREAD. Called by LoopAudioSource the moment the block reaches the loop
    // end, between two mixer pulls — so no transport is inside its own
    // getNextAudioBlock here. setPosition() is absolute, which is what keeps the loop
    // from drifting: every iteration lands on the same sample no matter how the
    // boundary fell inside the block.
    const juce::ScopedTryLock stl(tracksLock);
    if (!stl.isLocked()) return; // a track install holds the vector; the next block wraps

    for (auto& track : juceTracks)
    {
        if (track->transportSource)
            track->transportSource->setPosition(timelineSeconds);
    }

    // The master fade window is positioned in output samples and would otherwise keep
    // running past the loop end (a fade-out during a repeat pass).
    if (masterEffectsSource)
        masterEffectsSource->setFadePosition((juce::int64)(timelineSeconds * outputSampleRate));
}
#endif

void AudioEngine::loadTrack(const std::string& trackId, const std::string& filePath,
                            double startSeconds, double songLength)
{
    // Register the track metadata synchronously (params arriving right after this
    // command land in TrackInfo and are applied when the decode finishes), then
    // queue the heavy decode to the background loader. This call must return
    // immediately: it runs on the WebSocket receive thread, and blocking here is
    // what used to stall play/seek commands for seconds after startup.
    LoadJob job;
    job.trackId = trackId;
    job.filePath = filePath;
    job.startSeconds = startSeconds;
    job.songLength = songLength;
    {
        std::lock_guard<std::mutex> lock(engineMutex);

        bool found = false;
        for (auto& t : tracks)
        {
            if (t.id == trackId)
            {
                t.filePath = filePath;
                found = true;
                break;
            }
        }
        if (!found)
        {
            TrackInfo nt;
            nt.id = trackId;
            nt.filePath = filePath;
            tracks.push_back(nt);
        }

        job.generation = loadGeneration;
        job.seq = ++loadSeqCounter;
        latestLoadSeq[trackId] = job.seq;
    }

#if USE_JUCE
    {
        std::lock_guard<std::mutex> ql(loadMutex);
        loadQueue.push_back(std::move(job));
    }
    loadCv.notify_one();
    LOG_DBG << "[AudioEngine] Track " << trackId << " queued for background load." << std::endl;
#else
    LOG_DBG << "[AudioEngine] Mock Track " << trackId << " loaded with " << filePath << std::endl;
    std::function<void(const std::string&, bool, int)> cb;
    {
        std::lock_guard<std::mutex> ql(loadMutex);
        cb = onTrackLoaded;
    }
    if (cb) cb(trackId, true, 0);
#endif
}

void AudioEngine::setTrackLoadedCallback(std::function<void(const std::string&, bool, int)> cb)
{
    std::lock_guard<std::mutex> ql(loadMutex);
    onTrackLoaded = std::move(cb);
}

void AudioEngine::loaderLoop()
{
    for (;;)
    {
        LoadJob job;
        {
            std::unique_lock<std::mutex> ql(loadMutex);
            loadCv.wait(ql, [this] { return loaderExit || !loadQueue.empty(); });
            if (loaderExit) return;
            job = std::move(loadQueue.front());
            loadQueue.pop_front();
            loaderBusy = true;
        }

        bool ok = false;
        try { ok = decodeAndInstallTrack(job); }
        catch (const std::exception& e) { std::cerr << "[AudioEngine] Track load failed: " << e.what() << std::endl; }
        catch (...) { std::cerr << "[AudioEngine] Track load failed (unknown error)" << std::endl; }

        int pending = 0;
        std::function<void(const std::string&, bool, int)> cb;
        {
            std::lock_guard<std::mutex> ql(loadMutex);
            loaderBusy = false;
            pending = (int)loadQueue.size();
            if (pending == 0) loadIdleCv.notify_all();
            cb = onTrackLoaded;
        }
        if (cb) cb(job.trackId, ok, pending);
    }
}

int AudioEngine::pendingLoadCount()
{
    std::lock_guard<std::mutex> ql(loadMutex);
    return (int)loadQueue.size() + (loaderBusy ? 1 : 0);
}

void AudioEngine::waitForLoadsIdle(int timeoutMs)
{
    std::unique_lock<std::mutex> ql(loadMutex);
    loadIdleCv.wait_for(ql, std::chrono::milliseconds(timeoutMs),
                        [this] { return loadQueue.empty() && !loaderBusy; });
}

bool AudioEngine::decodeAndInstallTrack(const LoadJob& job)
{
#if !USE_JUCE
    (void)job;
    return true;
#else
    const std::string& trackId = job.trackId;
    const std::string& filePath = job.filePath;

    // Skip stale jobs before paying for a decode: the project may have been
    // cleared (generation bump) or this track re-requested (newer seq).
    {
        std::lock_guard<std::mutex> lock(engineMutex);
        if (job.generation != loadGeneration) return false;
        auto it = latestLoadSeq.find(trackId);
        if (it == latestLoadSeq.end() || it->second != job.seq) return false;
    }

    juce::File file(filePath);
    if (!file.existsAsFile())
    {
        std::cerr << "[AudioEngine] File not found: " << filePath << std::endl;
        return false;
    }

    // For compressed formats (MP3/M4A/OGG/FLAC), JUCE's reader reports unreliable
    // lengths (observed over/under by tens of seconds across stems of the SAME song),
    // which skews automation timing and loop points. Decode to PCM via the bundled
    // ffmpeg (path passed in FOCUSDAW_FFMPEG) into a temp WAV, then read that — exact
    // length and content, matching the web engine. WAV/AIFF are read directly.
    juce::File fileToRead = file;
    juce::File tempWav;
    const juce::String ext = file.getFileExtension().toLowerCase();
    const bool isUncompressed = (ext == ".wav" || ext == ".aif" || ext == ".aiff");
    const char* ffmpegEnv = std::getenv("FOCUSDAW_FFMPEG");
    if (!isUncompressed && ffmpegEnv != nullptr && juce::File(juce::String(ffmpegEnv)).existsAsFile())
    {
        tempWav = juce::File::getSpecialLocation(juce::File::tempDirectory)
                      .getChildFile("focusdaw_dec_" + juce::String(juce::Time::getHighResolutionTicks()) + ".wav");
        juce::StringArray cmd;
        cmd.add(juce::String(ffmpegEnv));
        cmd.add("-y");
        cmd.add("-i");      cmd.add(file.getFullPathName());
        cmd.add("-vn");                       // drop any cover-art video stream
        cmd.add("-ac");     cmd.add("2");      // stereo for the mixer
        // v2.13.4 — float32: s16 would clip anything above 0 dBFS that the decoder
        // produces (MP3s routinely decode to peaks > 1.0); float keeps it, so pulling
        // the fader down recovers those peaks — same data as the renderer's ffmpeg decode.
        cmd.add("-c:a");    cmd.add("pcm_f32le");
        cmd.add(tempWav.getFullPathName());
        juce::ChildProcess proc;
        if (proc.start(cmd, juce::ChildProcess::wantStdOut | juce::ChildProcess::wantStdErr))
        {
            proc.readAllProcessOutput();      // drain so the pipe doesn't stall
            proc.waitForProcessToFinish(120000);
        }
        if (tempWav.existsAsFile() && tempWav.getSize() > 1024)
        {
            fileToRead = tempWav;
        }
        else
        {
            std::cerr << "[AudioEngine] ffmpeg decode failed; reading original directly: " << filePath << std::endl;
            tempWav.deleteFile();
            tempWav = juce::File();
        }
    }

    std::unique_ptr<juce::AudioFormatReader> reader(formatManager.createReaderFor(fileToRead));
    if (reader == nullptr)
    {
        std::cerr << "[AudioEngine] Failed to create reader for file: " << filePath << std::endl;
        if (tempWav != juce::File()) tempWav.deleteFile();
        return false;
    }

    // Decode the ENTIRE (now-PCM) file into memory and play it from a MemoryAudioSource.
    // Streaming + re-seeking compressed files on every play/stop gave frame-imprecise
    // seeks that drifted the audio (tracks desynced, song "slowed") while the transport's
    // nominal read position still looked perfect. An in-memory PCM buffer seeks
    // sample-exact, matching the web-audio engine (which also fully decodes up front).
    const double fileSampleRate = reader->sampleRate > 0 ? reader->sampleRate : 44100.0;
    const int numChannels = juce::jmax(1, (int)reader->numChannels);
    const juce::int64 totalLen = reader->lengthInSamples;

    juce::AudioBuffer<float> decoded(numChannels, (int)juce::jmax((juce::int64)1, totalLen));
    reader->read(&decoded, 0, (int)totalLen, 0, true, true);
    reader.reset();
    if (tempWav != juce::File()) tempWav.deleteFile(); // PCM is now in `decoded`

    // The native mixer is stereo. MemoryAudioSource keeps the buffer's original
    // channel count, so a mono recording would otherwise fill channel 0 only and
    // play from the left speaker. Expand mono PCM to dual-mono before constructing
    // the source, matching Web Audio's default mono-to-stereo speaker upmix.
    if (decoded.getNumChannels() == 1)
    {
        decoded.setSize(2, decoded.getNumSamples(), true, true, true);
        decoded.copyFrom(1, 0, decoded, 0, 0, decoded.getNumSamples());
    }

    // Place the clip on the song timeline. Native loops each track at its own buffer
    // length, so a short Audio In recording (e.g. 1s) among full-length stems would
    // repeat every second. Prepend lead-in silence for the clip's start offset and
    // pad the tail out to the song length so per-track looping wraps at the SONG
    // boundary, in sync with the stems — and the recording plays at its real position.
    // A 50ms tolerance leaves full-length stems (start=0, len≈song) untouched, so
    // their well-tested playback is unchanged.
    {
        const juce::int64 clipSamples = decoded.getNumSamples();
        const juce::int64 tol = (juce::int64)(0.05 * fileSampleRate);
        const juce::int64 leadSamples = job.startSeconds > 0.0
            ? (juce::int64)std::llround(job.startSeconds * fileSampleRate) : 0;
        const juce::int64 songSamples = job.songLength > 0.0
            ? (juce::int64)std::llround(job.songLength * fileSampleRate) : 0;
        juce::int64 totalSamples = leadSamples + clipSamples;
        if (songSamples > totalSamples) totalSamples = songSamples;
        if (leadSamples > tol || totalSamples > clipSamples + tol)
        {
            juce::AudioBuffer<float> placed(decoded.getNumChannels(), (int)totalSamples);
            placed.clear();
            for (int ch = 0; ch < decoded.getNumChannels(); ++ch)
                placed.copyFrom(ch, (int)leadSamples, decoded, ch, 0, (int)clipSamples);
            decoded = std::move(placed);
            LOG_DBG << "[AudioEngine] Track " << trackId << " placed: lead=" << leadSamples
                      << ", clip=" << clipSamples << ", total=" << totalSamples
                      << " samples @ " << fileSampleRate << " Hz" << std::endl;
        }
    }

    double deviceSampleRate = 44100.0;
    if (auto* currentDevice = deviceManager.getCurrentAudioDevice())
    {
        deviceSampleRate = currentDevice->getCurrentSampleRate();
    }

    // copyMemory=true → the source owns its own copy, so `decoded` can go out of scope.
    auto memSource = std::make_unique<juce::MemoryAudioSource>(decoded, true, false);
    auto trackSource = std::make_unique<TrackAudioSource>(std::move(memSource), fileSampleRate, deviceSampleRate);
    trackSource->id = trackId;

    // Install into the live graph. Only this final phase takes engineMutex, so
    // play/seek/param commands stay responsive while files decode.
    std::lock_guard<std::mutex> lock(engineMutex);

    // Re-check staleness: the project may have been cleared, the track removed,
    // or a newer load of the same track requested while we were decoding.
    if (job.generation != loadGeneration) return false;
    {
        auto it = latestLoadSeq.find(trackId);
        if (it == latestLoadSeq.end() || it->second != job.seq) return false;
    }

    // Sync parameters (incl. any that arrived while the file was decoding)
    bool stillRegistered = false;
    for (const auto& t : tracks)
    {
        if (t.id == trackId)
        {
            trackSource->volume = t.volume;
            trackSource->pan = t.pan;
            trackSource->mute = t.mute;
            trackSource->solo = t.solo;
            trackSource->reverbSend.store(t.reverbSend);
            trackSource->echoSend.store(t.echoSend);
            // Vocal channel-strip insert — apply params that may have arrived while decoding.
            trackSource->vocalEnabled.store(t.vocalEnabled);
            trackSource->vocalEqOn.store(t.vocalEqOn);
            for (int i = 0; i < 9; ++i) trackSource->vocalEq[i].store(t.vocalEq[i]);
            trackSource->vocalCompOn.store(t.vocalCompOn);
            trackSource->vocalCompThreshold.store(t.vocalCompThreshold);
            trackSource->vocalCompRatio.store(t.vocalCompRatio);
            trackSource->vocalCompAttack.store(t.vocalCompAttack);
            trackSource->vocalCompRelease.store(t.vocalCompRelease);
            trackSource->vocalCompMakeup.store(t.vocalCompMakeup);
            trackSource->vocalHpfOn.store(t.vocalHpfOn);
            trackSource->vocalHpfFreq.store(t.vocalHpfFreq);
            trackSource->vocalGateOn.store(t.vocalGateOn);
            trackSource->vocalGateThreshold.store(t.vocalGateThreshold);
            trackSource->vocalGateRatio.store(t.vocalGateRatio);
            trackSource->vocalGateAttack.store(t.vocalGateAttack);
            trackSource->vocalGateRelease.store(t.vocalGateRelease);
            trackSource->vocalDeEssOn.store(t.vocalDeEssOn);
            trackSource->vocalDeEssFreq.store(t.vocalDeEssFreq);
            trackSource->vocalDeEssThreshold.store(t.vocalDeEssThreshold);
            trackSource->vocalDeEssAmount.store(t.vocalDeEssAmount);
            trackSource->vocalEqDirty.store(true);
            trackSource->vocalHpfDirty.store(true);
            trackSource->vocalDeEssDirty.store(true);
            if (t.autoOn || !t.autoPoints.empty())
                trackSource->setAutomation(t.autoOn, t.autoCurved, t.autoPoints);
            stillRegistered = true;
            break;
        }
    }
    if (!stillRegistered) return false; // removed while decoding

    trackSource->setLooping(loopEnabled);

    // `playheadSeconds` is refreshed by the 100ms status timer and can therefore
    // be stale during a hot add. Read the live reference transport while holding
    // the install lock, then position the new source BEFORE it is started.
    double liveJoinPosition = playheadSeconds;
    if (playing && !juceTracks.empty() && juceTracks[0]->transportSource)
        liveJoinPosition = juceTracks[0]->getCurrentPositionSeconds();

    for (size_t i = 0; i < juceTracks.size(); ++i)
    {
        if (juceTracks[i]->id == trackId)
        {
            mixerSource.removeInputSource(juceTracks[i].get());
            {
                // Destroying the replaced track under tracksLock so the audio thread's
                // loop rewind can never walk a dangling TrackAudioSource.
                const juce::ScopedLock sl(tracksLock);
                juceTracks[i] = std::move(trackSource);
            }
            juceTracks[i]->reverbSendBuffer = masterEffectsSource ? masterEffectsSource->getReverbSendBuffer() : nullptr;
            mixerSource.addInputSource(juceTracks[i].get(), false);

            if (playing)
            {
                juceTracks[i]->transportSource->setPosition(liveJoinPosition);
                juceTracks[i]->beginJoinFade();
                juceTracks[i]->transportSource->start();
            }

            updateSoloStates();
            updateDspParams();
            LOG_DBG << "[AudioEngine] Track " << trackId << " reloaded and replaced in JUCE engine." << std::endl;
            return true;
        }
    }

    trackSource->reverbSendBuffer = masterEffectsSource ? masterEffectsSource->getReverbSendBuffer() : nullptr;
    mixerSource.addInputSource(trackSource.get(), false);
    if (playing)
    {
        trackSource->transportSource->setPosition(liveJoinPosition);
        trackSource->beginJoinFade();
        trackSource->transportSource->start();
    }

    {
        // push_back can reallocate the vector the audio thread's loop rewind walks.
        const juce::ScopedLock sl(tracksLock);
        juceTracks.push_back(std::move(trackSource));
    }
    updateSoloStates();
    updateDspParams();
    LOG_DBG << "[AudioEngine] Track " << trackId << " loaded in JUCE engine." << std::endl;
    return true;
#endif
}

void AudioEngine::setTrackParam(const std::string& trackId, const std::string& key, float value)
{
    std::lock_guard<std::mutex> lock(engineMutex);
    for (auto& t : tracks)
    {
        if (t.id == trackId)
        {
            // Solo/Mute are mutually exclusive on the same track (mirror the web engine):
            // enabling one clears the other, so soloing a muted track makes it audible.
            if (key == "volume") t.volume = value;
            else if (key == "pan") t.pan = value;
            else if (key == "mute") { t.mute = (value > 0.5f); if (t.mute) t.solo = false; }
            else if (key == "solo") { t.solo = (value > 0.5f); if (t.solo) t.mute = false; }
            else if (key == "reverb") t.reverbSend = value;
            else if (key == "echo") t.echoSend = value;
            else if (key == "vocalEnabled") t.vocalEnabled = (value > 0.5f);
            else if (key == "vocalEqOn") t.vocalEqOn = (value > 0.5f);
            else if (key == "vocalCompOn") t.vocalCompOn = (value > 0.5f);
            else if (key == "vocalCompThreshold") t.vocalCompThreshold = value;
            else if (key == "vocalCompRatio") t.vocalCompRatio = value;
            else if (key == "vocalCompAttack") t.vocalCompAttack = value;
            else if (key == "vocalCompRelease") t.vocalCompRelease = value;
            else if (key == "vocalCompMakeup") t.vocalCompMakeup = value;
            else if (key == "vocalHpfOn") t.vocalHpfOn = (value > 0.5f);
            else if (key == "vocalHpfFreq") t.vocalHpfFreq = value;
            else if (key == "vocalGateOn") t.vocalGateOn = (value > 0.5f);
            else if (key == "vocalGateThreshold") t.vocalGateThreshold = value;
            else if (key == "vocalGateRatio") t.vocalGateRatio = value;
            else if (key == "vocalGateAttack") t.vocalGateAttack = value;
            else if (key == "vocalGateRelease") t.vocalGateRelease = value;
            else if (key == "vocalDeEssOn") t.vocalDeEssOn = (value > 0.5f);
            else if (key == "vocalDeEssFreq") t.vocalDeEssFreq = value;
            else if (key == "vocalDeEssThreshold") t.vocalDeEssThreshold = value;
            else if (key == "vocalDeEssAmount") t.vocalDeEssAmount = value;
            else if (key.rfind("vocalEq", 0) == 0 && key.size() == 8)
            {
                int idx = key[7] - '0';
                if (idx >= 0 && idx < 9) t.vocalEq[idx] = value;
            }
            break;
        }
    }

#if USE_JUCE
    for (auto& track : juceTracks)
    {
        if (track->id == trackId)
        {
            if (key == "volume")
            {
                track->volume = value;
            }
            else if (key == "pan")
            {
                track->pan = value;
            }
            else if (key == "mute")
            {
                track->mute = (value > 0.5f);
                if (track->mute) track->solo = false; // mute clears solo (mutually exclusive)
                updateSoloStates();
            }
            else if (key == "solo")
            {
                track->solo = (value > 0.5f);
                if (track->solo) track->mute = false; // solo clears mute (mutually exclusive)
                updateSoloStates();
            }
            else if (key == "reverb")
            {
                track->reverbSend.store(value);
            }
            else if (key == "echo")
            {
                track->echoSend.store(value);
            }
            else if (key == "vocalEnabled") { track->vocalEnabled.store(value > 0.5f); track->vocalEqDirty.store(true); }
            else if (key == "vocalEqOn")    { track->vocalEqOn.store(value > 0.5f); track->vocalEqDirty.store(true); }
            else if (key == "vocalCompOn")  { track->vocalCompOn.store(value > 0.5f); }
            else if (key == "vocalCompThreshold") track->vocalCompThreshold.store(value);
            else if (key == "vocalCompRatio")     track->vocalCompRatio.store(value);
            else if (key == "vocalCompAttack")    track->vocalCompAttack.store(value);
            else if (key == "vocalCompRelease")   track->vocalCompRelease.store(value);
            else if (key == "vocalCompMakeup")    track->vocalCompMakeup.store(value);
            else if (key == "vocalHpfOn")         track->vocalHpfOn.store(value > 0.5f);
            else if (key == "vocalHpfFreq")       { track->vocalHpfFreq.store(value); track->vocalHpfDirty.store(true); }
            else if (key == "vocalGateOn")        track->vocalGateOn.store(value > 0.5f);
            else if (key == "vocalGateThreshold") track->vocalGateThreshold.store(value);
            else if (key == "vocalGateRatio")     track->vocalGateRatio.store(value);
            else if (key == "vocalGateAttack")    track->vocalGateAttack.store(value);
            else if (key == "vocalGateRelease")   track->vocalGateRelease.store(value);
            else if (key == "vocalDeEssOn")        track->vocalDeEssOn.store(value > 0.5f);
            else if (key == "vocalDeEssFreq")      { track->vocalDeEssFreq.store(value); track->vocalDeEssDirty.store(true); }
            else if (key == "vocalDeEssThreshold") track->vocalDeEssThreshold.store(value);
            else if (key == "vocalDeEssAmount")    track->vocalDeEssAmount.store(value);
            else if (key.rfind("vocalEq", 0) == 0 && key.size() == 8)
            {
                int idx = key[7] - '0';
                if (idx >= 0 && idx < 9) { track->vocalEq[idx].store(value); track->vocalEqDirty.store(true); }
            }
            break;
        }
    }
#endif

    LOG_DBG << "[AudioEngine] Parameter " << key << " set to " << value << " for track " << trackId << std::endl;
}

void AudioEngine::setTrackAutomation(const std::string& trackId, bool autoOn, bool curved, const std::vector<float>& flatPoints)
{
    std::lock_guard<std::mutex> lock(engineMutex);

    // Keep a copy in TrackInfo: with async loads the JUCE track may not exist yet
    // when the automation command arrives, and it's applied on install.
    for (auto& t : tracks)
    {
        if (t.id == trackId)
        {
            t.autoOn = autoOn;
            t.autoCurved = curved;
            t.autoPoints = flatPoints;
            break;
        }
    }

#if USE_JUCE
    for (auto& track : juceTracks)
    {
        if (track->id == trackId)
        {
            track->setAutomation(autoOn, curved, flatPoints);
            LOG_DBG << "[AudioEngine] Track automation set: id=" << trackId
                      << ", autoOn=" << (autoOn ? 1 : 0)
                      << ", curved=" << (curved ? 1 : 0)
                      << ", points=" << (flatPoints.size() / 2) << std::endl;
            break;
        }
    }
#else
    juce::ignoreUnused(trackId, autoOn, curved, flatPoints);
#endif
}

void AudioEngine::removeTrack(const std::string& trackId)
{
    std::lock_guard<std::mutex> lock(engineMutex);

    for (auto it = tracks.begin(); it != tracks.end(); ++it)
    {
        if (it->id == trackId) { tracks.erase(it); break; }
    }
    latestLoadSeq.erase(trackId); // void any in-flight background load of this track

#if USE_JUCE
    for (size_t i = 0; i < juceTracks.size(); ++i)
    {
        if (juceTracks[i]->id == trackId)
        {
            // Pull it out of the mixer before destroying the source so the audio
            // thread never reads a freed TrackAudioSource.
            mixerSource.removeInputSource(juceTracks[i].get());
            {
                const juce::ScopedLock sl(tracksLock);
                juceTracks.erase(juceTracks.begin() + i);
            }
            break;
        }
    }
    updateSoloStates();
#endif

    // Removing the LAST track must stop the transport. Otherwise `playing` stays
    // true with a frozen playheadSeconds (updatePlayhead needs a track to advance),
    // the broadcasts keep jittering the UI playbar at the stale position, and the
    // next track load would install into "playing" state and resume from there.
    if (tracks.empty())
    {
        playing = false;
        playheadSeconds = 0.0;
#if USE_JUCE
        if (masterEffectsSource) masterEffectsSource->setFadeActive(false);
#endif
    }

    LOG_DBG << "[AudioEngine] Track " << trackId << " removed from JUCE engine." << std::endl;
}

void AudioEngine::clearTracks()
{
    std::lock_guard<std::mutex> lock(engineMutex);
    tracks.clear();
    playheadSeconds = 0.0;
    playing = false;

    // Void every queued/in-flight background load so a track decoded for the OLD
    // project can't be installed into the new one.
    loadGeneration++;
    latestLoadSeq.clear();
    {
        std::lock_guard<std::mutex> ql(loadMutex);
        loadQueue.clear();
        if (!loaderBusy) loadIdleCv.notify_all();
    }

    // A New Project must not inherit the previous project's transpose / time-stretch
    // state. The JS engine already resets tempo on clearTracks, but the native DSP
    // state lived on independently — so a fresh project kept playing the old key.
    variKey = false;
    keyShift = 0;
    currentKey = "";
    detectedKey = "";
    variBpm = false;

#if USE_JUCE
    mixerSource.removeAllInputs();
    {
        const juce::ScopedLock sl(tracksLock);
        juceTracks.clear();
    }
    if (loopSource)
    {
        loopSource->setRunning(false);
        loopSource->setPosition(0.0);
    }
#endif

    LOG_DBG << "[AudioEngine] All tracks cleared (transpose/tempo DSP reset)." << std::endl;
}

void AudioEngine::clearAllMuteSolo()
{
    std::lock_guard<std::mutex> lock(engineMutex);
    for (auto& t : tracks)
    {
        t.mute = false;
        t.solo = false;
    }

#if USE_JUCE
    for (auto& track : juceTracks)
    {
        track->mute = false;
        track->solo = false;
    }
    updateSoloStates();
#endif

    LOG_DBG << "[AudioEngine] All mute/solo cleared." << std::endl;
}

static int getSemitoneDifference(const std::string& origKey, const std::string& targetKey)
{
    auto getPitchClass = [](const std::string& k) -> int {
        if (k.empty()) return -1;
        std::string name = k;
        if (name.back() == 'm') name = name.substr(0, name.size() - 1);
        
        if (name == "C") return 0;
        if (name == "C#" || name == "Db") return 1;
        if (name == "D") return 2;
        if (name == "D#" || name == "Eb") return 3;
        if (name == "E") return 4;
        if (name == "F") return 5;
        if (name == "F#" || name == "Gb") return 6;
        if (name == "G") return 7;
        if (name == "G#" || name == "Ab") return 8;
        if (name == "A") return 9;
        if (name == "A#" || name == "Bb") return 10;
        if (name == "B") return 11;
        return -1;
    };
    
    int orig = getPitchClass(origKey);
    int target = getPitchClass(targetKey);
    if (orig == -1 || target == -1) return 0;
    
    int diff = target - orig;
    while (diff > 6) diff -= 12;
    while (diff < -6) diff += 12;
    return diff;
}

void AudioEngine::setProjectBpm(double bpm)
{
    std::lock_guard<std::mutex> lock(engineMutex);
    projectBpm = bpm;
    LOG_DBG << "[AudioEngine] Project BPM set to " << projectBpm << std::endl;
    updateDspParams();
}

void AudioEngine::setPlaybackBpm(double bpm)
{
    std::lock_guard<std::mutex> lock(engineMutex);
    playbackBpm = bpm;
    LOG_DBG << "[AudioEngine] Playback BPM set to " << playbackBpm << std::endl;
    updateDspParams();
}

void AudioEngine::setVariBpm(bool on)
{
    std::lock_guard<std::mutex> lock(engineMutex);
    variBpm = on;
    LOG_DBG << "[AudioEngine] Vari BPM: " << (variBpm ? "ON" : "OFF") << std::endl;
    updateDspParams();
}

void AudioEngine::setVariKey(bool on)
{
    std::lock_guard<std::mutex> lock(engineMutex);
    variKey = on;
    LOG_DBG << "[AudioEngine] Vari Key: " << (variKey ? "ON" : "OFF") << std::endl;
    updateDspParams();
}

void AudioEngine::setKey(const std::string& key)
{
    std::lock_guard<std::mutex> lock(engineMutex);
    currentKey = key;
    LOG_DBG << "[AudioEngine] Key set to " << currentKey << std::endl;
    updateDspParams();
}

void AudioEngine::setDetectedKey(const std::string& key)
{
    std::lock_guard<std::mutex> lock(engineMutex);
    detectedKey = key;
    LOG_DBG << "[AudioEngine] Detected reference Key set to " << detectedKey << std::endl;
    updateDspParams();
}

void AudioEngine::setKeyShift(int semitones)
{
    std::lock_guard<std::mutex> lock(engineMutex);
    if (semitones < -6) semitones = -6;
    if (semitones > 6) semitones = 6;
    keyShift = semitones;
    LOG_DBG << "[AudioEngine] Key shift set to " << keyShift << " semitones" << std::endl;
    updateDspParams();
}

void AudioEngine::setMaster(const std::string& key, float value)
{
    std::lock_guard<std::mutex> lock(engineMutex);
    if (key == "volume")
    {
        masterVolume = value;
#if USE_JUCE
        if (masterGainSource) masterGainSource->masterGain.store(value);
#endif
    }
    else if (key == "fadeIn" || key == "fadeOut")
    {
        if (key == "fadeIn") fadeIn = value; else fadeOut = value;
#if USE_JUCE
        // Live-update the active fade window if currently playing.
        if (playing && masterEffectsSource && !juceTracks.empty())
        {
            double sr = sampleRate > 0 ? sampleRate : 44100.0;
            configureMasterFade(juceTracks[0]->getLengthSeconds(), sr);
        }
#endif
    }
#if USE_JUCE
    else if (key == "reverb")
    {
        if (masterEffectsSource) masterEffectsSource->setReverbLevel(value);
    }
    else if (key == "echo")
    {
        if (masterEffectsSource) masterEffectsSource->setEchoLevel(value);
    }
    else if (key == "widener")
    {
        if (masterEffectsSource) masterEffectsSource->setWidenerLevel(value);
    }
    else if (key == "saturation")
    {
        if (masterEffectsSource) masterEffectsSource->setSaturationLevel(value);
    }
    else if (key == "exciter")
    {
        if (masterEffectsSource) masterEffectsSource->setExciterLevel(value);
    }
#endif
    LOG_DBG << "[AudioEngine] Master parameter " << key << " set to " << value << std::endl;
}

void AudioEngine::configureMasterFade(double songLenSeconds, double sr)
{
#if USE_JUCE
    if (!masterEffectsSource) return;
    if (songLenSeconds <= 0.0 || sr <= 0.0)
    {
        masterEffectsSource->setFadeWindow(0, 0, 0);
        return;
    }
    double fi = fadeIn, fo = fadeOut;
    double half = songLenSeconds / 2.0;
    if (fi > half) fi = half;
    if (fo > half) fo = half;
    if (fi < 0.0) fi = 0.0;
    if (fo < 0.0) fo = 0.0;
    masterEffectsSource->setFadeWindow(
        (juce::int64)(fi * sr),
        (juce::int64)(fo * sr),
        (juce::int64)(songLenSeconds * sr));
#else
    (void)songLenSeconds; (void)sr;
#endif
}

void AudioEngine::setMasterBand(int index, float db)
{
#if USE_JUCE
    if (masterEffectsSource) masterEffectsSource->setMasterBand(index, db);
#endif
    LOG_DBG << "[AudioEngine] Master EQ band " << index << " set to " << db << " dB" << std::endl;
}

void AudioEngine::setRoom(const RoomSpec& spec)
{
#if USE_JUCE
    if (masterEffectsSource) masterEffectsSource->setRoom(spec);
#endif
    LOG_DBG << "[AudioEngine] Ambience room set: wet=" << spec.wet
              << ", decay=" << spec.decay << ", preDelay=" << spec.preDelay
              << ", damp=" << spec.damp << ", width=" << spec.width
              << ", echo=" << spec.echo << ", size=" << spec.size
              << ", erGain=" << spec.erGain << std::endl;
}

void AudioEngine::setMasterBands(const std::vector<float>& bands)
{
#if USE_JUCE
    if (masterEffectsSource)
    {
        for (size_t i = 0; i < std::min(bands.size(), (size_t)9); ++i)
        {
            masterEffectsSource->setMasterBand((int)i, bands[i]);
        }
    }
#endif
    LOG_DBG << "[AudioEngine] Master EQ bands updated" << std::endl;
}

double AudioEngine::getPlayhead() const
{
    // Lock: the status timer thread calls this while the client thread may be
    // mutating juceTracks (loadTrack/clearTracks). Reading juceTracks[0] without
    // the lock races the vector's reallocation/clear → use-after-free / heap corruption.
    std::lock_guard<std::mutex> lock(engineMutex);
#if USE_JUCE
    // Only trust the live transport WHILE PLAYING. When stopped, playheadSeconds is the
    // authoritative playhead (kept current by seek() and updatePlayhead()). Reading
    // juceTracks[0]'s transport while stopped reported 0 right after a clip edit reloaded
    // that track — its freshly-installed source sits at position 0 until the next play —
    // which yanked the playbar to 0 on the next status broadcast.
    if (playing && !juceTracks.empty() && juceTracks[0]->transportSource)
    {
        return juceTracks[0]->transportSource->getCurrentPosition();
    }
#endif
    return playheadSeconds;
}

void AudioEngine::updatePlayhead()
{
    std::lock_guard<std::mutex> lock(engineMutex);
#if USE_JUCE
    if (playing && !juceTracks.empty() && juceTracks[0]->transportSource)
    {
        playheadSeconds = juceTracks[0]->getCurrentPositionSeconds();

        if (!loopEnabled && juceTracks[0]->hasFinished())
        {
            playing = false;
            playheadSeconds = 0.0;
            for (auto& track : juceTracks)
            {
                if (track->transportSource)
                {
                    track->transportSource->stop();
                    track->transportSource->setPosition(0.0);
                }
            }
            LOG_DBG << "[AudioEngine] Playback completed" << std::endl;
        }
    }
#else
    if (playing)
    {
        double speed = playbackBpm / projectBpm;
        playheadSeconds += 0.1 * speed;
    }
#endif
}

#if USE_JUCE
void AudioEngine::updateSoloStates()
{
    bool anySolo = false;
    for (const auto& track : juceTracks)
    {
        if (track->solo)
        {
            anySolo = true;
            break;
        }
    }
    for (auto& track : juceTracks)
    {
        track->soloActive = anySolo;
    }
}
#endif

void AudioEngine::updateDspParams()
{
    float targetTempo = 1.0f;
    if (variBpm && projectBpm > 0 && playbackBpm > 0)
    {
        targetTempo = (float)(playbackBpm / projectBpm);
        if (targetTempo < 0.25f) targetTempo = 0.25f;
        if (targetTempo > 4.0f) targetTempo = 4.0f;
    }

    // Pitch shift comes straight from the JS-supplied integer offset (clamped to
    // −6..+6). Only applied when Vari Key is on. We no longer re-derive the shift
    // from key strings, which avoids enharmonic/major-minor parsing ambiguity.
    float targetPitchShift = 0.0f;
    if (variKey)
    {
        int s = keyShift;
        if (s < -6) s = -6;
        if (s > 6) s = 6;
        targetPitchShift = (float)s;
    }

#if USE_JUCE
    for (auto& track : juceTracks)
    {
        track->setTempo(targetTempo);
        track->setPitchShift(targetPitchShift);
    }
    // The loop range is expressed in project-timeline seconds, which Vari BPM makes run
    // faster/slower than real time by exactly this factor (1.0 when Vari BPM is off).
    if (loopSource) loopSource->setTimelineRate(targetTempo);
#endif
    
    LOG_DBG << "[AudioEngine] DSP parameters updated: Tempo=" << targetTempo 
              << ", PitchShift=" << targetPitchShift << " semitones" << std::endl;
}

void AudioEngine::exportMix(const std::string& exportId,
                            const std::string& tempOutputPath,
                            double targetSampleRate,
                            double durationSeconds,
                            bool normalize,
                            float lufsTarget,
                            bool preservePitch,
                            double fadeInSeconds,
                            double fadeOutSeconds,
                            std::function<void(float)> progressCallback,
                            std::function<void(const std::string&, const std::string&)> completionCallback)
{
#if !USE_JUCE
    // ==========================================
    // Mock Mode Implementation (USE_JUCE=0)
    // ==========================================
    LOG_DBG << "[AudioEngine] Mock Export started: id=" << exportId 
              << ", path=" << tempOutputPath << ", sampleRate=" << targetSampleRate 
              << ", duration=" << durationSeconds << ", normalize=" << normalize 
              << ", target=" << lufsTarget << ", preservePitch=" << preservePitch << std::endl;

    struct WavHeader {
        char riff[4] = {'R', 'I', 'F', 'F'};
        uint32_t fileSize = 0;
        char wave[4] = {'W', 'A', 'V', 'E'};
        char fmt[4] = {'f', 'm', 't', ' '};
        uint32_t fmtLen = 16;
        uint16_t formatType = 1; // PCM
        uint16_t channels = 2;
        uint32_t sampleRate = 44100;
        uint32_t byteRate = 44100 * 2 * 2;
        uint16_t blockAlign = 4;
        uint16_t bitsPerSample = 16;
        char data[4] = {'d', 'a', 't', 'a'};
        uint32_t dataLen = 0;
    };

    std::ofstream out(tempOutputPath, std::ios::binary);
    if (!out) {
        completionCallback("", "Failed to create output file for mock export");
        return;
    }

    WavHeader header;
    header.sampleRate = (uint32_t)targetSampleRate;
    header.byteRate = header.sampleRate * 2 * 2;
    uint32_t numSamples = (uint32_t)(targetSampleRate * durationSeconds);
    header.dataLen = numSamples * 2 * 2;
    header.fileSize = 44 + header.dataLen - 8;

    out.write(reinterpret_cast<const char*>(&header), 44);
    std::vector<char> silence(4096, 0);
    uint32_t bytesWritten = 0;
    while (bytesWritten < header.dataLen) {
        uint32_t toWrite = std::min((uint32_t)silence.size(), header.dataLen - bytesWritten);
        out.write(silence.data(), toWrite);
        bytesWritten += toWrite;
    }
    out.close();

    int steps = normalize ? 20 : 10;
    for (int i = 1; i <= steps; ++i) {
        std::this_thread::sleep_for(std::chrono::milliseconds(150));
        float p = (float)i / (float)steps;
        progressCallback(p);
    }

    LOG_DBG << "[AudioEngine] Mock Export completed: " << tempOutputPath << std::endl;
    completionCallback(tempOutputPath, "");

#else
    // ==========================================
    // JUCE Engine Implementation (USE_JUCE=1)
    // ==========================================
    LOG_DBG << "[AudioEngine] JUCE Offline Export started: id=" << exportId
              << ", path=" << tempOutputPath << ", sampleRate=" << targetSampleRate
              << ", duration=" << durationSeconds << ", normalize=" << normalize
              << ", target=" << lufsTarget << ", preservePitch=" << preservePitch << std::endl;

    // A 0/NaN/absurd rate from the client would write a broken file and — because the whole
    // graph is prepared at this rate — poison the transports' resampling ratio for every later
    // export. Clamp to a sane audio range up front.
    if (!std::isfinite(targetSampleRate) || targetSampleRate < 8000.0 || targetSampleRate > 192000.0) {
        std::cerr << "[AudioEngine] Export got an out-of-range sampleRate (" << targetSampleRate
                  << ") — using 44100." << std::endl;
        targetSampleRate = 44100.0;
    }

    // Tracks may still be decoding in the background (async loadTrack); rendering
    // now would silently miss them. This runs on the detached export thread, so
    // blocking here is fine.
    waitForLoadsIdle();

    bool wasPlaying = false;
    std::vector<TrackAudioSource*> activeTracks;

    // Offline export reuses the same master source graph as realtime playback.
    // Detach the device callback during export so the audio device cannot pull
    // from the same transports/effects while the offline pass is rendering.
    bool realtimeCallbackSuspended = true;
    deviceManager.removeAudioCallback(&sourcePlayer);
    sourcePlayer.setSource(nullptr);
    // The export renders through the SAME graph (masterEffects -> gain -> loop -> mixer),
    // and an export is always the whole timeline — the Repeat region must not wrap it.
    if (loopSource) loopSource->setBypassed(true);
    LOG_DBG << "[AudioEngine] Realtime audio callback suspended for offline export." << std::endl;
    auto restoreRealtimeCallback = [&]() {
        if (!realtimeCallbackSuspended)
            return;
        if (loopSource) loopSource->setBypassed(false);
        sourcePlayer.setSource(masterEffectsSource.get());
        deviceManager.addAudioCallback(&sourcePlayer);
        realtimeCallbackSuspended = false;
        LOG_DBG << "[AudioEngine] Realtime audio callback restored after offline export." << std::endl;
    };
    
    {
        std::lock_guard<std::mutex> lock(engineMutex);
        wasPlaying = playing;
        if (playing) {
            playing = false;
            for (auto& track : juceTracks) {
                if (track->transportSource) track->transportSource->stop();
            }
        }
        
        for (auto& track : juceTracks) {
            activeTracks.push_back(track.get());
        }
    }

    if (activeTracks.empty()) {
        std::cerr << "[AudioEngine] JUCE Offline Export aborted: no tracks are loaded in the native engine." << std::endl;

        {
            std::lock_guard<std::mutex> lock(engineMutex);
            if (wasPlaying) {
                playing = true;
                for (auto& track : juceTracks) {
                    if (track->transportSource) {
                        track->transportSource->setPosition(playheadSeconds);
                        track->transportSource->start();
                    }
                }
                if (loopSource) loopSource->setPosition(playheadSeconds);
            }
        }

        restoreRealtimeCallback();
        completionCallback("", "Native export has no loaded tracks. Falling back to Web Audio export.");
        return;
    }

    struct Biquad {
        double b0 = 1, b1 = 0, b2 = 0;
        double a1 = 0, a2 = 0;
        double x1 = 0, x2 = 0;
        double y1 = 0, y2 = 0;
        void reset() { x1 = x2 = y1 = y2 = 0; }
        inline double process(double x) {
            double y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
            x2 = x1;
            x1 = x;
            y2 = y1;
            y1 = y;
            return y;
        }
    };

    Biquad filterL1, filterL2, filterR1, filterR2;
    if (std::abs(targetSampleRate - 48000.0) < 1000.0) {
        filterL1.b0 = 1.53512485958697; filterL1.b1 = -2.69169618940638; filterL1.b2 = 1.19839281085188;
        filterL1.a1 = -1.69065929318241; filterL1.a2 = 0.73248077421538;
        filterL2.b0 = 1.0; filterL2.b1 = -2.0; filterL2.b2 = 1.0;
        filterL2.a1 = -1.99004745410009; filterL2.a2 = 0.99007225016205;
    } else {
        filterL1.b0 = 1.5306585975175342; filterL1.b1 = -2.650960341708842; filterL1.b2 = 1.1690802613271708;
        filterL1.a1 = -1.663655113276838; filterL1.a2 = 0.7124336304127003;
        filterL2.b0 = 1.0; filterL2.b1 = -2.0; filterL2.b2 = 1.0;
        filterL2.a1 = -1.9890530672685913; filterL2.a2 = 0.9890785194459522;
    }
    filterR1 = filterL1; filterR2 = filterL2;

    int samplesPer100ms = (int)(0.1 * targetSampleRate);
    std::vector<double> msL, msR;
    double sumSqL = 0, sumSqR = 0;
    int samplesAccumulated = 0;
    double rawSumSq = 0.0;
    double rawPeak = 0.0;
    juce::int64 rawSamplesMeasured = 0;

    int blockSize = 512;
    juce::int64 totalSamplesToRender = (juce::int64)(durationSeconds * targetSampleRate);
    juce::int64 samplesRendered = 0;

    // Prepare pipeline at export sample rate
    if (masterEffectsSource) {
        masterEffectsSource->prepareToPlay(blockSize, targetSampleRate);
        masterEffectsSource->reset();
    }
    if (masterGainSource) {
        masterGainSource->prepareToPlay(blockSize, targetSampleRate);
        masterGainSource->masterGain.store(masterVolume);
    }

    for (auto* track : activeTracks) {
        track->prepareToPlay(blockSize, targetSampleRate);
        track->reverbSendBuffer = masterEffectsSource ? masterEffectsSource->getReverbSendBuffer() : nullptr;
        track->reset();
        track->setPreservePitch(preservePitch);
        track->setOfflineRendering(true, preservePitch);
        track->setLooping(false);
        track->transportSource->setPosition(0.0);
        track->transportSource->start();
    }

    // Push the latest tempo/pitch into each track's SoundTouch before rendering.
    // Realtime playback normally does this via setters, but a fresh project that is
    // exported without ever pressing Play would otherwise render at the wrong
    // key/tempo (Bug②). Runs after the per-track setOfflineRendering above so the
    // pitch shift is not overwritten.
    {
        std::lock_guard<std::mutex> lock(engineMutex);
        updateDspParams();
    }

    LOG_DBG << "[AudioEngine] Offline track rendering enabled (via transportSource): tracks=" << activeTracks.size()
              << ", soundTouch=" << (preservePitch ? 1 : 0) << std::endl;

    // Master fade in/out over the export timeline. The bridge already converts the
    // project fade seconds to output seconds (mirrors web renderMix fadeIn/graphRate).
    {
        juce::int64 fadeInS = (juce::int64)(fadeInSeconds * targetSampleRate);
        juce::int64 fadeOutS = (juce::int64)(fadeOutSeconds * targetSampleRate);
        if (fadeInS < 0) fadeInS = 0;
        if (fadeOutS < 0) fadeOutS = 0;
        if (fadeInS > totalSamplesToRender / 2) fadeInS = totalSamplesToRender / 2;
        if (fadeOutS > totalSamplesToRender / 2) fadeOutS = totalSamplesToRender / 2;
        if (masterEffectsSource)
        {
            masterEffectsSource->setFadeWindow(fadeInS, fadeOutS, totalSamplesToRender);
            masterEffectsSource->setFadePosition(0);
            masterEffectsSource->setFadeActive(true);
        }
        LOG_DBG << "[AudioEngine] Export fade: inSamples=" << fadeInS << ", outSamples=" << fadeOutS
                  << ", total=" << totalSamplesToRender << std::endl;
    }

    bool success = true;
    std::string errorMsg = "";

    // PASS 1: Measurement (Only if normalize is true)
    if (normalize) {
        while (samplesRendered < totalSamplesToRender) {
            int currentBlockSize = (int)std::min((juce::int64)blockSize, totalSamplesToRender - samplesRendered);

            juce::AudioBuffer<float> blockBuffer(2, currentBlockSize);
            blockBuffer.clear();
            juce::AudioSourceChannelInfo info(&blockBuffer, 0, currentBlockSize);

            {
                double phaseStart = (double)samplesRendered / (double)totalSamplesToRender;
                double phaseEnd = (double)(samplesRendered + currentBlockSize) / (double)totalSamplesToRender;
                for (auto* t : activeTracks) t->setOfflineAutomationPhase(phaseStart, phaseEnd);
            }

            if (masterEffectsSource) {
                masterEffectsSource->getNextAudioBlock(info);
            }

            const float* srcL = blockBuffer.getReadPointer(0);
            const float* srcR = blockBuffer.getReadPointer(1);
            for (int i = 0; i < currentBlockSize; ++i) {
                double rawL = srcL[i];
                double rawR = srcR[i];
                rawSumSq += rawL * rawL + rawR * rawR;
                rawPeak = std::max(rawPeak, std::max(std::abs(rawL), std::abs(rawR)));
                rawSamplesMeasured += 2;

                double yL = filterL2.process(filterL1.process(srcL[i]));
                double yR = filterR2.process(filterR1.process(srcR[i]));

                sumSqL += yL * yL;
                sumSqR += yR * yR;
                samplesAccumulated++;

                if (samplesAccumulated >= samplesPer100ms) {
                    msL.push_back(sumSqL / samplesAccumulated);
                    msR.push_back(sumSqR / samplesAccumulated);
                    sumSqL = 0;
                    sumSqR = 0;
                    samplesAccumulated = 0;
                }
            }

            samplesRendered += currentBlockSize;
            progressCallback((float)samplesRendered / (float)totalSamplesToRender * 0.45f);
        }

        if (samplesAccumulated > 0) {
            msL.push_back(sumSqL / samplesAccumulated);
            msR.push_back(sumSqR / samplesAccumulated);
        }
    }

    // Make-up gain ONLY. Master volume stays on masterGainSource (in front of the effects,
    // where it belongs and where PASS 1 measured it); this is the post-effects loudness trim
    // applied in the write loop. It used to be seeded with masterVolume because it replaced
    // masterGainSource — with the two separated, seeding it here would apply master volume twice.
    float targetGain = 1.0f;
    if (normalize) {
        double measuredLufs = -70.0;
        size_t num100ms = msL.size();
        if (num100ms >= 4) {
            std::vector<double> blockLoudness;
            std::vector<double> blockSumMS;
            for (size_t i = 0; i <= num100ms - 4; ++i) {
                double avgL = (msL[i] + msL[i+1] + msL[i+2] + msL[i+3]) / 4.0;
                double avgR = (msR[i] + msR[i+1] + msR[i+2] + msR[i+3]) / 4.0;
                double sumMS = avgL + avgR;
                double db = -0.691 + 10.0 * std::log10(std::max(sumMS, 1e-12));
                blockLoudness.push_back(db);
                blockSumMS.push_back(sumMS);
            }
            double sumMS_Gate1 = 0;
            int count_Gate1 = 0;
            for (size_t i = 0; i < blockLoudness.size(); ++i) {
                if (blockLoudness[i] > -70.0) {
                    sumMS_Gate1 += blockSumMS[i];
                    count_Gate1++;
                }
            }
            if (count_Gate1 > 0) {
                double gamma_a = -0.691 + 10.0 * std::log10(sumMS_Gate1 / count_Gate1);
                double sumMS_Gate2 = 0;
                int count_Gate2 = 0;
                double relativeThreshold = gamma_a - 10.0;
                for (size_t i = 0; i < blockLoudness.size(); ++i) {
                    if (blockLoudness[i] > relativeThreshold) {
                        sumMS_Gate2 += blockSumMS[i];
                        count_Gate2++;
                    }
                }
                if (count_Gate2 > 0) {
                    measuredLufs = -0.691 + 10.0 * std::log10(sumMS_Gate2 / count_Gate2);
                }
            }
        }

        if (measuredLufs <= -69.99 && rawSamplesMeasured > 0 && rawPeak > 1.0e-6) {
            double rawMeanSquarePerChannel = rawSumSq / (double)rawSamplesMeasured;
            double rawStereoSumMS = rawMeanSquarePerChannel * 2.0;
            measuredLufs = -0.691 + 10.0 * std::log10(std::max(rawStereoSumMS, 1.0e-12));
            LOG_DBG << "[AudioEngine] LUFS gate fallback used: rawPeak=" << rawPeak
                      << ", rawRms=" << std::sqrt(rawMeanSquarePerChannel)
                      << ", fallbackLufs=" << measuredLufs << std::endl;
        }

        LOG_DBG << "[AudioEngine] Measured LUFS: " << measuredLufs << std::endl;
        
        double gainDb = lufsTarget - measuredLufs;
        if (gainDb > 15.0) gainDb = 15.0;
        targetGain = (float)std::pow(10.0, gainDb / 20.0);
    }

    // The loudness make-up gain is applied AFTER the master effects (see the write loop
    // below), NOT here. masterGainSource feeds MasterEffectsAudioSource, whose last stage is
    // an unconditional soft clipper (tanh above 0.9). Putting the make-up gain in front of it
    // drove every peak into that waveshaper:
    //   user's mix peaked at -1.3 dBFS (0.861); +8.4 dB make-up -> 2.26 into a stage that
    //   saturates at 1.0, i.e. ~7.1 dB of the measured 7.3 dB crest collapse (18.1 -> 10.8)
    //   came from the clipper, on every drum hit. Effects were all OFF, so it was the only
    //   non-linearity in the chain. Normalize OFF and attenuating targets stayed clean because
    //   nothing crossed the knee.
    // Keeping master volume here means PASS 1's measurement and PASS 2's output share the same
    // chain, so the make-up gain lands the loudness exactly instead of being reshaped by the
    // clipper on the way.
    if (masterGainSource) {
        masterGainSource->masterGain.store(masterVolume);
    }

    // Reset pipeline for the second rendering pass
    if (masterEffectsSource) {
        masterEffectsSource->reset();
    }
    for (auto* track : activeTracks) {
        track->reset();
        track->setOfflineRendering(true, preservePitch);
        track->setLooping(false);
        track->transportSource->setPosition(0.0);
        track->transportSource->start();
    }
    samplesRendered = 0;
    // Re-arm the master fade from the start for the write pass (PASS 1 advanced it).
    if (masterEffectsSource) masterEffectsSource->setFadePosition(0);

    juce::File outputFile (tempOutputPath);
    outputFile.deleteFile();
    
    std::unique_ptr<juce::FileOutputStream> fileStream = outputFile.createOutputStream();
    if (fileStream == nullptr) {
        success = false;
        errorMsg = "Failed to create output stream for temp file: " + tempOutputPath;
    }

    if (success) {
        juce::WavAudioFormat wavFormat;
        std::unique_ptr<juce::AudioFormatWriter> writer (
            wavFormat.createWriterFor(fileStream.get(), targetSampleRate, 2, 16, {}, 0)
        );

        if (writer == nullptr) {
            success = false;
            errorMsg = "Failed to create WAV encoder.";
        } else {
            fileStream.release();

            // Look-ahead 8 ms (was 2 ms). The gain ramp spans the look-ahead window, so 2 ms
            // meant the gain moved over a span far shorter than one cycle of a kick drum
            // (55 Hz = 18 ms) — that reshapes the low-frequency waveform itself, which is what
            // remained audible as "noise on the drums" after the clipper was taken out of the
            // path (v1.41.2). 8 ms is about half a kick cycle and is the usual range for a
            // mastering limiter. Measured audibility on the user's material, crest 17.4 dB:
            //   target -14 -> crest -2.7 dB, LRA -0.1  : clean
            //   target -12 -> crest -4.2 dB, LRA -0.6  : faintly audible
            //   target  -9 -> crest -5.9 dB, LRA -1.7  : clearly audible
            int limiterLookahead = (int)(0.008 * targetSampleRate);
            if (limiterLookahead < 1) limiterLookahead = 1;
            std::vector<float> limitBufferL(limiterLookahead, 0.0f);
            std::vector<float> limitBufferR(limiterLookahead, 0.0f);
            int limitWriteIdx = 0;
            float envelope = 0.0f;
            float limitThreshold = std::pow(10.0f, -1.0f / 20.0f);
            // Release 80 ms on the envelope, plus a 60 ms glide on the gain itself (below).
            // The glide is applied ONLY while the gain is recovering — never while it is being
            // pulled down — so the ceiling still cannot be breached.
            float releaseFactor = (float)std::exp(-1.0 / (0.080 * targetSampleRate));
            float releaseSmooth = 1.0f - (float)std::exp(-1.0 / (0.060 * targetSampleRate));
            float smoothedGain = 1.0f;

            // Sliding-window maximum over the look-ahead buffer, via a monotonic deque.
            // The old code re-scanned the whole buffer for every sample; at 8 ms that would be
            // ~700 comparisons per sample. This is O(1) amortised, so the longer window costs
            // nothing (it is in fact faster than the 2 ms version was).
            const int dqCap = limiterLookahead + 1;
            std::vector<float> dqVal(dqCap, 0.0f);
            std::vector<long long> dqPos(dqCap, 0);
            int dqHead = 0, dqTail = 0;
            long long sampleCounter = 0;
            // Attack ramp. The envelope used to jump straight to the required reduction in a
            // SINGLE sample, which puts a step in the gain — a discontinuity in the waveform,
            // heard as a click on every peak that crosses the threshold. With Normalize on,
            // the make-up gain pushes every drum hit over the threshold, so it fired on each
            // one (user report 2026-07-20: noise on drums at -9/-12/-14 LUFS alike, clean with
            // Normalize off, because then nothing crosses the threshold).
            // A new peak enters the look-ahead buffer limiterLookahead samples before it
            // reaches the output, so rising by 1/limiterLookahead per sample always gets the
            // gain there in time — now as a ramp instead of a step.
            const float riseStep = 1.0f / (float)limiterLookahead;

            // v2.13.4 — look-ahead latency compensation. The ring buffer reads slot
            // (write+1) % L, i.e. the sample written L-1 samples ago, so the limiter delays
            // the mix by exactly L-1 samples (44.1k: 351, 48k: 383, 96k: 767 — L depends on
            // the rate, so use the variable, never a constant). Before this the file opened
            // with L-1 samples of silence and the song's last L-1 samples were never written
            // (measured: export 351 samples late vs the source, 168.000 s both).
            // Now: render L-1 extra samples and drop the first L-1 outputs — same length,
            // aligned to the timeline, nothing cut. The extra input is SILENCE, not more mix:
            // past the song end the master fade returns to gain 1 (fadeGainAt p > total), and
            // the tracks/automation have no meaning there — it only flushes the limiter.
            const juce::int64 limiterLatency = (juce::int64)(limiterLookahead - 1);
            const juce::int64 renderTotal = totalSamplesToRender + limiterLatency;
            juce::int64 outputSkip = limiterLatency;

            float baseProgress = normalize ? 0.5f : 0.0f;
            float progressScale = normalize ? 0.5f : 1.0f;

            while (samplesRendered < renderTotal && success) {
                const bool inSong = samplesRendered < totalSamplesToRender;
                // Blocks never straddle the song end: mix inside, silence after.
                int currentBlockSize = (int)std::min((juce::int64)blockSize,
                    (inSong ? totalSamplesToRender : renderTotal) - samplesRendered);

                juce::AudioBuffer<float> blockBuffer(2, currentBlockSize);
                blockBuffer.clear();
                juce::AudioSourceChannelInfo info(&blockBuffer, 0, currentBlockSize);

                if (inSong) {
                    {
                        double phaseStart = (double)samplesRendered / (double)totalSamplesToRender;
                        double phaseEnd = (double)(samplesRendered + currentBlockSize) / (double)totalSamplesToRender;
                        for (auto* t : activeTracks) t->setOfflineAutomationPhase(phaseStart, phaseEnd);
                    }

                    if (masterEffectsSource) {
                        masterEffectsSource->getNextAudioBlock(info);
                    }
                }

                float* outL = blockBuffer.getWritePointer(0);
                float* outR = blockBuffer.getWritePointer(1);

                for (int i = 0; i < currentBlockSize; ++i) {
                    // Loudness make-up goes here — after the master FX (and its soft clipper),
                    // before the limiter. targetGain is 1.0 when normalize is off.
                    float xL = outL[i] * targetGain;
                    float xR = outR[i] * targetGain;

                    limitBufferL[limitWriteIdx] = xL;
                    limitBufferR[limitWriteIdx] = xR;

                    int limitReadIdx = (limitWriteIdx + 1) % limiterLookahead;
                    float delayedL = limitBufferL[limitReadIdx];
                    float delayedR = limitBufferR[limitReadIdx];

                    // Push this sample's peak, keeping the deque monotonically decreasing, then
                    // drop entries that have fallen out of the look-ahead window. The front is
                    // the window maximum.
                    const float v = std::max(std::abs(xL), std::abs(xR));
                    while (dqTail != dqHead) {
                        const int prev = (dqTail - 1 + dqCap) % dqCap;
                        if (dqVal[prev] <= v) dqTail = prev; else break;
                    }
                    dqVal[dqTail] = v;
                    dqPos[dqTail] = sampleCounter;
                    dqTail = (dqTail + 1) % dqCap;
                    while (dqPos[dqHead] <= sampleCounter - limiterLookahead)
                        dqHead = (dqHead + 1) % dqCap;
                    const float peak = dqVal[dqHead];

                    float reduction = 0.0f;
                    if (peak > limitThreshold) {
                        reduction = 1.0f - (limitThreshold / peak);
                    }

                    // Rise on a ramp; fall on the release curve, but never below what this
                    // sample actually needs (std::max keeps the ceiling honoured).
                    if (reduction > envelope)
                        envelope = std::min(reduction, envelope + riseStep);
                    else
                        envelope = std::max(reduction, envelope * releaseFactor);

                    // Glide the gain back up on release; take reductions immediately so the
                    // ceiling is never breached by the smoothing.
                    const float gainTarget = 1.0f - envelope;
                    if (gainTarget < smoothedGain) smoothedGain = gainTarget;
                    else smoothedGain += (gainTarget - smoothedGain) * releaseSmooth;

                    outL[i] = delayedL * smoothedGain;
                    outR[i] = delayedR * smoothedGain;
                    ++sampleCounter;

                    limitWriteIdx = (limitWriteIdx + 1) % limiterLookahead;
                }

                // Drop the first limiterLatency outputs (the look-ahead fill, all silence).
                const int skip = (int)std::min((juce::int64)currentBlockSize, outputSkip);
                outputSkip -= skip;
                if (currentBlockSize - skip > 0
                    && !writer->writeFromAudioSampleBuffer(blockBuffer, skip, currentBlockSize - skip)) {
                    success = false;
                    errorMsg = "Disk write failed during export.";
                    break;
                }

                samplesRendered += currentBlockSize;
                progressCallback(baseProgress + ((float)samplesRendered / (float)renderTotal) * progressScale);
            }
        }
    }

    // Stop and restore track transport settings
    for (auto* track : activeTracks) {
        track->setOfflineRendering(false);
        track->setLooping(true);
        track->transportSource->stop();
        track->transportSource->setPosition(0.0);
    }
    // Disable the export fade window; realtime resume (below) re-arms it if needed.
    if (masterEffectsSource) masterEffectsSource->setFadeActive(false);

    // Restore real-time playback master gain
    if (masterGainSource) {
        masterGainSource->masterGain.store(masterVolume);
    }

    // Re-prepare pipeline for real-time sample rate & buffer size
    double originalSampleRate = 44100.0;
    int originalBlockSize = 512;
    if (auto* currentDevice = deviceManager.getCurrentAudioDevice()) {
        // A device that is closed or mid-switch reports 0 here. Preparing the transports with
        // 0 Hz sets an infinite resampling ratio that only blows up on the NEXT export
        // ("Error: Excessive samplerate" from SoundTouch) — keep the safe defaults instead.
        const double sr = currentDevice->getCurrentSampleRate();
        const int bs = currentDevice->getCurrentBufferSizeSamples();
        if (sr > 0.0) originalSampleRate = sr;
        if (bs > 0) originalBlockSize = bs;
        if (sr <= 0.0 || bs <= 0)
            std::cerr << "[AudioEngine] Device reported rate=" << sr << " blockSize=" << bs
                      << " after export — falling back to " << originalSampleRate << "/"
                      << originalBlockSize << std::endl;
    }
    
    if (masterEffectsSource) {
        masterEffectsSource->prepareToPlay(originalBlockSize, originalSampleRate);
        masterEffectsSource->reset();
    }
    if (masterGainSource) {
        masterGainSource->prepareToPlay(originalBlockSize, originalSampleRate);
    }
    for (auto* track : activeTracks) {
        track->prepareToPlay(originalBlockSize, originalSampleRate);
        track->reverbSendBuffer = masterEffectsSource ? masterEffectsSource->getReverbSendBuffer() : nullptr;
        track->reset();
        track->setPreservePitch(true);
    }

    {
        std::lock_guard<std::mutex> lock(engineMutex);
        if (wasPlaying) {
            playing = true;
            for (auto& track : juceTracks) {
                if (track->transportSource) {
                    track->transportSource->setPosition(playheadSeconds);
                    track->transportSource->start();
                }
            }
            if (loopSource) loopSource->setPosition(playheadSeconds);
            // Re-arm the realtime master fade for resumed playback.
            if (masterEffectsSource && !juceTracks.empty()) {
                configureMasterFade(juceTracks[0]->getLengthSeconds(), originalSampleRate);
                masterEffectsSource->setFadePosition((juce::int64)(playheadSeconds * originalSampleRate));
                masterEffectsSource->setFadeActive(true);
            }
        }
    }

    restoreRealtimeCallback();

    if (success) {
        LOG_DBG << "[AudioEngine] JUCE Offline Export completed successfully: " << tempOutputPath << std::endl;
        completionCallback(tempOutputPath, "");
    } else {
        std::cerr << "[AudioEngine] JUCE Offline Export failed: " << errorMsg << std::endl;
        completionCallback("", errorMsg);
    }
#endif
}

float AudioEngine::getTrackMagnitude(const std::string& trackId)
{
#if USE_JUCE
    std::lock_guard<std::mutex> lock(engineMutex);
    // When stopped/paused no audio is produced, so the cached per-track magnitude is
    // stale (frozen at the last played block). Report silence so meters fall to zero.
    if (!playing) return 0.0f;
    for (auto& track : juceTracks)
    {
        if (track->id == trackId)
        {
            return track->currentMagnitude.load();
        }
    }
#endif
    return 0.0f;
}

void AudioEngine::getTrackVocalGr(const std::string& trackId, float& gate, float& comp, float& deEss)
{
    gate = comp = deEss = 0.0f;
#if USE_JUCE
    std::lock_guard<std::mutex> lock(engineMutex);
    if (!playing) return; // meters fall to zero when stopped (mirror getTrackMagnitude)
    for (auto& track : juceTracks)
    {
        if (track->id == trackId)
        {
            gate = track->gateGrDb.load();
            comp = track->compGrDb.load();
            deEss = track->deEssGrDb.load();
            return;
        }
    }
#else
    juce::ignoreUnused(trackId);
#endif
}

std::pair<float, float> AudioEngine::getMasterMagnitude()
{
#if USE_JUCE
    std::lock_guard<std::mutex> lock(engineMutex);
    if (!playing) return { 0.0f, 0.0f }; // silence when stopped/paused (see getTrackMagnitude)
    if (masterEffectsSource)
    {
        return { masterEffectsSource->getMagnitudeL(), masterEffectsSource->getMagnitudeR() };
    }
#endif
    return { 0.0f, 0.0f };
}

static std::string jsonEscapeString(const std::string& s)
{
    std::string out;
    out.reserve(s.size());
    for (char c : s)
    {
        if (c == '"' || c == '\\') { out += '\\'; out += c; }
        else if ((unsigned char)c < 0x20) { out += ' '; } // control chars can't appear raw in JSON
        else out += c;
    }
    return out;
}

#if USE_JUCE
// Run fn on the JUCE message thread and hand its string back to the calling
// (WebSocket) thread. AudioDeviceManager/WASAPI work must not run on arbitrary
// threads — the COM objects live in the message thread's apartment. The shared
// state keeps the lambda's storage alive even if the caller times out.
static std::string runOnMessageThread(std::function<std::string()> fn, const std::string& timeoutResult)
{
    if (juce::MessageManager::getInstance()->isThisTheMessageThread())
        return fn();

    struct State { std::string result; juce::WaitableEvent done; };
    auto state = std::make_shared<State>();
    juce::MessageManager::callAsync([state, fn]
    {
        state->result = fn();
        state->done.signal();
    });
    if (!state->done.wait(8000))
        return timeoutResult;
    return state->result;
}
#endif

static std::string diagEscape(const std::string& v)
{
    std::string out;
    for (char c : v)
    {
        if (c == '"' || c == '\\') { out += '\\'; out += c; }
        else if ((unsigned char)c < 0x20) out += ' ';
        else out += c;
    }
    return out;
}

std::string AudioEngine::getDiagnosticsJson(const std::string& requestId)
{
    std::ostringstream j;
    std::lock_guard<std::mutex> lock(engineMutex);
    j << "{\"event\":\"diagnostics\",\"requestId\":\"" << diagEscape(requestId) << "\""
      << ",\"playing\":" << (playing ? "true" : "false")
      << ",\"playheadSeconds\":" << playheadSeconds
      << ",\"registry\":[";
    for (size_t i = 0; i < tracks.size(); ++i)
    {
        const auto& t = tracks[i];
        if (i) j << ",";
        j << "{\"id\":\"" << diagEscape(t.id) << "\",\"mute\":" << (t.mute ? "true" : "false")
          << ",\"solo\":" << (t.solo ? "true" : "false") << ",\"volume\":" << t.volume
          << ",\"filePath\":\"" << diagEscape(t.filePath) << "\"}";
    }
    j << "],\"installed\":[";
#if USE_JUCE
    {
        const juce::ScopedLock sl(tracksLock);
        for (size_t i = 0; i < juceTracks.size(); ++i)
        {
            const auto& t = juceTracks[i];
            if (i) j << ",";
            const bool hasTransport = t->transportSource != nullptr;
            j << "{\"id\":\"" << diagEscape(t->id) << "\""
              << ",\"mute\":" << (t->mute.load() ? "true" : "false")
              << ",\"solo\":" << (t->solo.load() ? "true" : "false")
              << ",\"soloActive\":" << (t->soloActive.load() ? "true" : "false")
              << ",\"volume\":" << t->volume
              << ",\"level\":" << t->currentMagnitude.load()
              << ",\"transportPlaying\":" << (hasTransport && t->transportSource->isPlaying() ? "true" : "false")
              << ",\"position\":" << (hasTransport ? t->transportSource->getCurrentPosition() : -1.0)
              << ",\"length\":" << (hasTransport ? t->transportSource->getLengthInSeconds() : -1.0)
              << "}";
        }
    }
#endif
    j << "]}";
    return j.str();
}

std::string AudioEngine::getAudioDevicesJson()
{
#if USE_JUCE
    return runOnMessageThread([this]() -> std::string
    {
        std::ostringstream json;
        juce::AudioDeviceManager::AudioDeviceSetup setup = deviceManager.getAudioDeviceSetup();
        double sr = 0.0;
        int buf = 0, latIn = 0, latOut = 0;
        juce::StringArray inChNames;
        if (auto* dev = deviceManager.getCurrentAudioDevice())
        {
            sr = dev->getCurrentSampleRate();
            buf = dev->getCurrentBufferSizeSamples();
            // Real input channel names of the open device (e.g. "Analogue 1",
            // "Analogue 2" on a Focusrite) so the per-track port dropdown can be
            // built from the actual interface instead of a fixed Input 1/2/1-2 list.
            inChNames = dev->getInputChannelNames();
            // Driver-reported latency in samples. On WASAPI these already include
            // the buffer size (stream latency + buffer), so round-trip is simply
            // (in + out) / sampleRate — an estimate, not a measured loopback value.
            latIn = dev->getInputLatencyInSamples();
            latOut = dev->getOutputLatencyInSamples();
        }
        json << "{\"event\":\"audioDevices\",\"current\":{"
             << "\"type\":\"" << jsonEscapeString(deviceManager.getCurrentAudioDeviceType().toStdString()) << "\","
             << "\"name\":\"" << jsonEscapeString(setup.outputDeviceName.toStdString()) << "\","
             << "\"inputName\":\"" << jsonEscapeString(setup.inputDeviceName.toStdString()) << "\","
             << "\"inputChannelNames\":[";
        for (int c = 0; c < inChNames.size(); ++c)
        {
            json << "\"" << jsonEscapeString(inChNames[c].toStdString()) << "\"";
            if (c + 1 < inChNames.size()) json << ",";
        }
        json << "],"
             << "\"sampleRate\":" << sr << ",\"bufferSize\":" << buf
             << ",\"inputLatency\":" << latIn << ",\"outputLatency\":" << latOut << "},\"types\":[";

        const auto& types = deviceManager.getAvailableDeviceTypes();
        for (int i = 0; i < types.size(); ++i)
        {
            auto* type = types.getUnchecked(i);
            juce::StringArray names, inputNames;
            try
            {
                type->scanForDevices();
                names = type->getDeviceNames(false);   // output devices
                inputNames = type->getDeviceNames(true);
            }
            catch (...)
            {
                // A wedged device type (e.g. an Exclusive endpoint left half-open
                // by a failed open) must not abort enumeration of every other type.
                // Emit it with empty lists and keep going so the user still sees
                // and can pick a working mode/device.
            }
            json << "{\"type\":\"" << jsonEscapeString(type->getTypeName().toStdString()) << "\",\"devices\":[";
            for (int d = 0; d < names.size(); ++d)
            {
                json << "\"" << jsonEscapeString(names[d].toStdString()) << "\"";
                if (d + 1 < names.size()) json << ",";
            }
            json << "],\"inputDevices\":[";
            for (int d = 0; d < inputNames.size(); ++d)
            {
                json << "\"" << jsonEscapeString(inputNames[d].toStdString()) << "\"";
                if (d + 1 < inputNames.size()) json << ",";
            }
            json << "]}";
            if (i + 1 < types.size()) json << ",";
        }
        json << "]}";
        return json.str();
    }, "{\"event\":\"audioDevices\",\"error\":\"timeout\",\"types\":[]}");
#else
    return "{\"event\":\"audioDevices\",\"types\":[]}";
#endif
}

std::string AudioEngine::setAudioDevice(const std::string& typeName, const std::string& deviceName)
{
#if USE_JUCE
    return runOnMessageThread([this, typeName, deviceName]() -> std::string
    {
        const auto& types = deviceManager.getAvailableDeviceTypes();
        if (types.isEmpty()) return "no audio device types available";

        // Empty type = the platform default type (JUCE lists it first: WASAPI shared).
        juce::String wantedType = typeName.empty() ? types.getUnchecked(0)->getTypeName()
                                                   : juce::String::fromUTF8(typeName.c_str());
        juce::AudioIODeviceType* typeObj = nullptr;
        for (int i = 0; i < types.size(); ++i)
            if (types.getUnchecked(i)->getTypeName() == wantedType) { typeObj = types.getUnchecked(i); break; }
        if (typeObj == nullptr) return "unknown device type: " + typeName;

        typeObj->scanForDevices();
        juce::StringArray names = typeObj->getDeviceNames(false);
        if (names.isEmpty()) return "no output devices for type: " + wantedType.toStdString();

        // Empty name = the type's default output device.
        juce::String wantedName = deviceName.empty()
            ? names[juce::jlimit(0, names.size() - 1, typeObj->getDefaultDeviceIndex(false))]
            : juce::String::fromUTF8(deviceName.c_str());
        if (!names.contains(wantedName)) return "unknown device: " + deviceName;

        if (deviceManager.getCurrentAudioDeviceType() != wantedType)
            deviceManager.setCurrentAudioDeviceType(wantedType, true);

        juce::AudioDeviceManager::AudioDeviceSetup setup = deviceManager.getAudioDeviceSetup();
        setup.outputDeviceName = wantedName;
        // Preserve the selected input while switching output devices.
        setup.useDefaultOutputChannels = true;
        juce::String err = deviceManager.setAudioDeviceSetup(setup, true);
        if (err.isNotEmpty()) return err.toStdString();

        {
            std::lock_guard<std::mutex> lock(engineMutex);
            if (auto* dev = deviceManager.getCurrentAudioDevice())
                sampleRate = dev->getCurrentSampleRate();
        }
        LOG_DBG << "[AudioEngine] Audio device switched: type=" << wantedType.toStdString()
                << ", name=" << wantedName.toStdString() << ", sr=" << sampleRate << std::endl;
        return std::string();
    }, "device switch timed out");
#else
    (void)typeName; (void)deviceName;
    return "native engine not available";
#endif
}

#if USE_JUCE
void AudioEngine::setInputDeviceLostCallback(std::function<void(const std::string&)> cb)
{
    std::lock_guard<std::mutex> lock(deviceLostMutex);
    onInputDeviceLost = std::move(cb);
}

void AudioEngine::audioDeviceListChanged()
{
    // A device was added or removed. Veto the keep-warm fast path once, so the next
    // setAudioInput really rebuilds instead of handing back a possibly-dead stream.
    deviceTopologyChanged.store(true);

    if (openedInputName.isEmpty()) return;

    // Is the input we opened still on the system? Read the type's cached list rather than
    // rescanning — JUCE has already refreshed it before calling us (WASAPI's
    // systemDeviceChanged does scan() first), and rescanning from inside a device-change
    // callback invites reentrancy.
    bool present = false;
    for (auto* type : deviceManager.getAvailableDeviceTypes())
    {
        if (type == nullptr) continue;
        if (openedInputType.isNotEmpty() && type->getTypeName() != openedInputType) continue;
        if (type->getDeviceNames(true).contains(openedInputName)) { present = true; break; }
    }

    if (present)
    {
        // Back again. We do NOT reopen it here on purpose: reopening means
        // closeAudioDevice(), which takes the OUTPUT down with it and would cut playback
        // the instant a mic is plugged in. The UI re-arms (or records) when the user asks.
        openedInputMissing = false;
        return;
    }

    if (openedInputMissing) return; // already announced
    openedInputMissing = true;
    LOG_DBG << "[AudioEngine] Input device disappeared: " << openedInputName.toStdString() << std::endl;

    std::function<void(const std::string&)> cb;
    {
        std::lock_guard<std::mutex> lock(deviceLostMutex);
        cb = onInputDeviceLost;
    }
    if (cb) cb(openedInputName.toStdString());
}
#else
void AudioEngine::setInputDeviceLostCallback(std::function<void(const std::string&)>) {}
#endif

std::string AudioEngine::setAudioInput(const std::string& typeName, const std::string& deviceName,
                                       const std::string& outputName,
                                       int channel, bool stereo, double requestedSampleRate, int requestedBufferSize)
{
#if USE_JUCE
    return runOnMessageThread([this, typeName, deviceName, outputName, channel, stereo, requestedSampleRate, requestedBufferSize]() -> std::string
    {
        const auto& types = deviceManager.getAvailableDeviceTypes();
        if (types.isEmpty()) return "no audio device types available";
        juce::String wantedType = typeName.empty() ? deviceManager.getCurrentAudioDeviceType()
                                                   : juce::String::fromUTF8(typeName.c_str());
        juce::AudioIODeviceType* typeObj = nullptr;
        for (auto* type : types)
            if (type->getTypeName() == wantedType) { typeObj = type; break; }
        if (!typeObj) return "unknown device type: " + typeName;
        typeObj->scanForDevices();
        auto names = typeObj->getDeviceNames(true);

        // Second, listener-independent hot-plug detector: compare this scan against the
        // last one we saw. The AudioIODeviceType listener SHOULD catch every add/remove,
        // but recovery must not hinge on it firing — and this catches the exact repro
        // (record while unplugged → the failed attempt records a list without the mic,
        // so the replug is seen as a change even if no event ever arrived).
        if (!lastInputDeviceList.isEmpty() && lastInputDeviceList != names)
        {
            LOG_DBG << "[AudioEngine] Input device list changed since the last request." << std::endl;
            deviceTopologyChanged.store(true);
        }
        lastInputDeviceList = names;
        juce::String wantedName = deviceName.empty()
            ? (names.isEmpty() ? juce::String() : names[juce::jlimit(0, names.size() - 1, typeObj->getDefaultDeviceIndex(true))])
            : juce::String::fromUTF8(deviceName.c_str());
        if (wantedName.isNotEmpty() && !names.contains(wantedName)) return "unknown input device: " + deviceName;

        // Resolve the output endpoint for the SAME setup so a device-type switch
        // (e.g. into Exclusive Mode) cannot leave the output on a stale default
        // (the old bug: picking an Exclusive input reopened output on the wrong
        // device and howled). Empty outputName preserves the existing output.
        juce::String wantedOutput;
        if (!outputName.empty())
        {
            wantedOutput = juce::String::fromUTF8(outputName.c_str());
            auto outNames = typeObj->getDeviceNames(false);
            if (!outNames.contains(wantedOutput)) return "unknown output device: " + outputName;
        }

        // Snapshot the working device so a failed open (Exclusive Mode is picky
        // about sample rate / buffer / channels) can be rolled back instead of
        // leaving the app with no audio at all.
        const juce::String prevType = deviceManager.getCurrentAudioDeviceType();
        const auto prevSetup = deviceManager.getAudioDeviceSetup();

        if (deviceManager.getCurrentAudioDeviceType() != wantedType)
            deviceManager.setCurrentAudioDeviceType(wantedType, true);
        auto setup = deviceManager.getAudioDeviceSetup();
        setup.inputDeviceName = wantedName;
        setup.useDefaultInputChannels = false;
        setup.inputChannels.clear();
        setup.inputChannels.setBit(juce::jmax(0, channel));
        if (stereo) setup.inputChannels.setBit(juce::jmax(0, channel) + 1);
        if (wantedOutput.isNotEmpty())
        {
            setup.outputDeviceName = wantedOutput;
            setup.useDefaultOutputChannels = true;
        }
        if (requestedSampleRate > 0) setup.sampleRate = requestedSampleRate;
        if (requestedBufferSize > 0) setup.bufferSize = requestedBufferSize;

        // Arming and Record may both request the same input. Re-applying an
        // identical setup makes WASAPI tear down and reopen its stream, which is
        // especially visible as a several-second delay on the first recording.
        // Keep the already-warm callback graph when every requested field matches.
        //
        // ...but ONLY while the device topology has not moved under us. Every field
        // below is read from OUR cached setup and from a device object that both
        // survive a hot-unplug, so after pulling the mic's USB they all still match
        // and this would hand back the same dead stream — for the rest of the session,
        // replug included (T-1.25.0-5). A hot-plug forces one real reopen instead.
        if (deviceTopologyChanged.load())
        {
            LOG_DBG << "[AudioEngine] Device list changed since the last input open — "
                    << "forcing a real reopen instead of reusing the warm device." << std::endl;
        }
        else if (auto* active = deviceManager.getCurrentAudioDevice())
        {
            const auto activeSetup = deviceManager.getAudioDeviceSetup();
            const bool sameType = deviceManager.getCurrentAudioDeviceType() == wantedType;
            const bool sameDevice = activeSetup.inputDeviceName == wantedName;
            const bool sameOutput = wantedOutput.isEmpty() || activeSetup.outputDeviceName == wantedOutput;
            const bool sameChannels = activeSetup.inputChannels == setup.inputChannels;
            const bool sameRate = requestedSampleRate <= 0
                || std::abs(active->getCurrentSampleRate() - requestedSampleRate) < 0.5;
            const bool sameBuffer = requestedBufferSize <= 0
                || active->getCurrentBufferSizeSamples() == requestedBufferSize;
            if (sameType && sameDevice && sameOutput && sameChannels && sameRate && sameBuffer
                && active->getActiveInputChannels().countNumberOfSetBits() > 0)
            {
                // Keep the cached engine rate in sync with the live device so
                // status/peak consumers never read a stale (init-output) rate.
                {
                    std::lock_guard<std::mutex> lock(engineMutex);
                    sampleRate = active->getCurrentSampleRate();
                }
                inputRecorder.configureInput(channel, stereo);
                return {};
            }
        }

        // After a hot-plug the device object must be REBUILT, and asking JUCE nicely is
        // not enough — setAudioDeviceSetup() no-ops on an unchanged setup:
        //
        //   if (newSetup != currentSetup) sendChangeMessage();
        //   else if (currentAudioDevice != nullptr) return {};      // ← silently "succeeds"
        //   ...
        //   const auto needsNewDevice = currentSetup.inputDeviceName != newSetup.inputDeviceName
        //                            || currentSetup.outputDeviceName != newSetup.outputDeviceName
        //                            || currentAudioDevice == nullptr;
        //
        // Unplug and replug the mic and every one of those fields is byte-identical, so
        // JUCE returns success without touching the dead WASAPI client — which is why
        // skipping our own fast path alone did NOT fix the replug (T-1.25.1-1 ③).
        // Closing first drops currentAudioDevice to nullptr, and both gates above then
        // fall through to a genuine createDevice().
        if (deviceTopologyChanged.load())
        {
            LOG_DBG << "[AudioEngine] Closing the audio device to force a real rebuild "
                    << "(a stale device object survives a hot-unplug)." << std::endl;
            deviceManager.closeAudioDevice();
        }

        // Exclusive Mode rejects a setup whose sample rate / buffer size the device
        // does not natively support (a rate carried over from the shared driver, or
        // a user-picked one), and can reject a specific input-channel mask. Try the
        // requested setup, then progressively relax rate/buffer, then channels.
        juce::String err = deviceManager.setAudioDeviceSetup(setup, true);
        if (err.isNotEmpty())
        {
            auto relaxed = setup;
            relaxed.sampleRate = 0; // 0 = let the device pick a supported rate
            relaxed.bufferSize = 0;
            err = deviceManager.setAudioDeviceSetup(relaxed, true);
            if (err.isNotEmpty())
            {
                relaxed.useDefaultInputChannels = true;
                relaxed.inputChannels.clear();
                err = deviceManager.setAudioDeviceSetup(relaxed, true);
            }
        }
        auto* active = deviceManager.getCurrentAudioDevice();
        const bool haveInput = active != nullptr
            && active->getActiveInputChannels().countNumberOfSetBits() > 0;
        if (err.isNotEmpty() || !haveInput)
        {
            // Roll back to the previously working device so playback/recording is
            // not left dead, and surface the real reason for the UI.
            if (deviceManager.getCurrentAudioDeviceType() != prevType)
                deviceManager.setCurrentAudioDeviceType(prevType, true);
            deviceManager.setAudioDeviceSetup(prevSetup, true);
            const std::string reason = err.isNotEmpty()
                ? err.toStdString()
                : std::string("the device opened without an active input channel");
            LOG_DBG << "[AudioEngine] setAudioInput failed (" << wantedType.toStdString()
                    << "): " << reason << " — restored previous device" << std::endl;
            return "Could not open " + wantedType.toStdString() + " device: " + reason;
        }
        // The input is open for real, so whatever hot-plug set this flag is now
        // accounted for and the warm path may be trusted again.
        deviceTopologyChanged.store(false);
        // Remember what "our mic" is, so audioDeviceListChanged can tell whether a later
        // device change took THIS input away (and not some unrelated headphone).
        openedInputName = wantedName;
        openedInputType = wantedType;
        openedInputMissing = false;
        {
            std::lock_guard<std::mutex> lock(engineMutex);
            sampleRate = active->getCurrentSampleRate();
        }
        inputRecorder.configureInput(channel, stereo);
        return {};
    }, "input device switch timed out");
#else
    (void)typeName; (void)deviceName; (void)outputName; (void)channel; (void)stereo; (void)requestedSampleRate; (void)requestedBufferSize;
    return "native engine not available";
#endif
}

std::string AudioEngine::startRecording(const std::string& filePath, int channel, bool stereo,
                                        float gain, bool monitor, bool limiter)
{
#if USE_JUCE
    auto* dev = deviceManager.getCurrentAudioDevice();
    if (!dev) return "audio device is not available";
    if (dev->getActiveInputChannels().countNumberOfSetBits() == 0)
    {
        // Output is intentionally opened first at startup so playback remains
        // available even when Windows has no default recording endpoint. If the
        // user leaves Device Setup on "System Default Input", lazily open that
        // input on the first Record press.
        const auto inputErr = setAudioInput("", "", "", channel, stereo, 0.0, 0);
        if (!inputErr.empty()) return inputErr;
        dev = deviceManager.getCurrentAudioDevice();
    }
    if (!dev || dev->getActiveInputChannels().countNumberOfSetBits() == 0)
        return "No active input channel. Select an Audio Input Device in Settings.";
    if (!inputRecorder.start(juce::File(juce::String::fromUTF8(filePath.c_str())),
                             dev->getCurrentSampleRate(), channel, stereo, gain, monitor, limiter))
        return "could not create recording file";
    return {};
#else
    (void)filePath; (void)channel; (void)stereo; (void)gain; (void)monitor; (void)limiter;
    return "native engine not available";
#endif
}

std::string AudioEngine::stopRecording()
{
#if USE_JUCE
    inputRecorder.stop();
    // Some Windows audio drivers rebuild their callback graph when an input stream
    // is finalized. Re-register the playback callback explicitly so metering cannot
    // continue while the physical output remains detached after recording.
    return runOnMessageThread([this]() -> std::string
    {
        deviceManager.removeAudioCallback(&sourcePlayer);
        sourcePlayer.setSource(masterEffectsSource.get());
        deviceManager.addAudioCallback(&sourcePlayer);
        return {};
    }, "playback output recovery timed out");
#else
    return "native engine not available";
#endif
}

void AudioEngine::cancelRecording()
{
#if USE_JUCE
    inputRecorder.cancel();
#endif
}

void AudioEngine::startCountIn(double bpm, int beats)
{
#if USE_JUCE
    metronome.start(bpm, beats);
#else
    (void) bpm; (void) beats;
#endif
}

void AudioEngine::stopMetronome()
{
#if USE_JUCE
    metronome.stop();
#endif
}

bool AudioEngine::isRecording() const
{
#if USE_JUCE
    return inputRecorder.isRecording();
#else
    return false;
#endif
}

float AudioEngine::getInputMagnitude() const
{
#if USE_JUCE
    return inputRecorder.getLevel();
#else
    return 0.0f;
#endif
}

float AudioEngine::getInputGainReduction() const
{
#if USE_JUCE
    return inputRecorder.getGainReduction();
#else
    return 0.0f;
#endif
}

long long AudioEngine::getRecordedSamples() const
{
#if USE_JUCE
    return (long long)inputRecorder.getSamplesWritten();
#else
    return 0;
#endif
}

std::vector<InputRecorder::PeakPoint> AudioEngine::drainRecordingPeaks()
{
#if USE_JUCE
    return inputRecorder.drainPeaks();
#else
    return {};
#endif
}

double AudioEngine::getRecordingSampleRate() const
{
#if USE_JUCE
    // The recorder captures the rate the WAV is actually written at when a take
    // starts. Fall back to the cached engine rate when idle.
    const double recSr = inputRecorder.getRecordingSampleRate();
    return recSr > 0 ? recSr : sampleRate;
#else
    return sampleRate;
#endif
}

std::vector<float> AudioEngine::getMasterBandLevels()
{
    std::vector<float> bands(9, 0.0f);
#if USE_JUCE
    std::lock_guard<std::mutex> lock(engineMutex);
    if (!playing) return bands; // silence when stopped/paused (see getTrackMagnitude)
    if (masterEffectsSource)
    {
        for (int i = 0; i < 9; ++i)
            bands[(size_t)i] = masterEffectsSource->getBandLevel(i);
    }
#endif
    return bands;
}

