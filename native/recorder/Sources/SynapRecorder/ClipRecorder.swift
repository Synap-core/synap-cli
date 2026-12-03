import AppKit
import AVFoundation
import CoreMedia
import Foundation
import RecorderCore
import ScreenCaptureKit

/// What a finished clip says about itself: the sidecar `<name>.json` written
/// next to `<name>.mp4` (the CLI reads it: `src/lib/recorder/outbox.ts`).
struct ClipInfo {
    var name: String
    var app: String
    var bundleId: String
    var windowTitle: String
    var windowTitles: [String]
    var startedAt: Date
    var endedAt: Date
    var durationMs: Int
    var device: String
    var width: Int
    var height: Int
    var fps: Int
    var codec: String
    var bytes: Int
    var mode: String

    func json() -> [String: Any] {
        let iso = ISO8601DateFormatter()
        iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return [
            "name": name, "app": app, "bundleId": bundleId,
            "windowTitle": windowTitle, "windowTitles": windowTitles,
            "startedAt": iso.string(from: startedAt), "endedAt": iso.string(from: endedAt),
            "durationMs": durationMs, "device": device,
            "width": width, "height": height, "fps": fps, "codec": codec,
            "bytes": bytes, "mode": mode, "recorder": "synap-recorder/\(recorderVersion)",
        ]
    }
}

let recorderVersion: String =
    (Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String) ?? "dev"

/// ONE clip: one SCStream feeding one AVAssetWriter. Every writer call runs on
/// `queue` (the stream's sample queue), so the writer is never touched from
/// two threads. While paused the stream keeps running and its frames are
/// dropped; on resume the gap is cut out of the timeline (`offset`), so a
/// clip never holds minutes of a frozen frame.
final class ClipRecorder: NSObject, SCStreamOutput, SCStreamDelegate {
    let name: String
    let fileURL: URL
    let settings: RecorderSettings
    let app: String
    let bundleId: String
    private(set) var windowTitles: [String] = []
    private let queue = DispatchQueue(label: "live.synap.recorder.samples")
    private var stream: SCStream?
    private var writer: AVAssetWriter?
    private var videoInput: AVAssetWriterInput?
    private var audioInput: AVAssetWriterInput?
    private var sessionStart = CMTime.invalid
    private var lastVideoPTS = CMTime.invalid
    private var offset = CMTime.zero
    private var paused = false
    private var resyncAfterPause = false
    private var frameSize = (width: 0, height: 0)
    private var reachedMax = false
    /// Set on `queue` once finishing began: a late sample never reaches a finished writer.
    private var finished = false
    let startedAt = Date()

    /// Called on the main queue once the clip is longer than `maxMinutes`.
    var onReachedMax: (() -> Void)?
    /// Called on the main queue when the stream stopped by itself (an app
    /// quit, the permission was taken away).
    var onStreamStopped: ((Error) -> Void)?
    /// Called on the main queue when the file can no longer be written (a full disk).
    var onWriterFailed: ((String) -> Void)?
    /// The display this clip records (a window moved to another one: a new clip).
    private(set) var displayID: CGDirectDisplayID = 0
    private var reportedFailure = false

    init(name: String, directory: URL, settings: RecorderSettings, app: String, bundleId: String, firstTitle: String?) {
        self.name = name
        self.fileURL = directory.appendingPathComponent("\(name).mp4")
        self.settings = settings
        self.app = app
        self.bundleId = bundleId
        super.init()
        if let t = firstTitle, !t.isEmpty { windowTitles.append(t) }
    }

    func noteTitle(_ title: String?) {
        guard let t = title, !t.isEmpty, windowTitles.last != t else { return }
        if windowTitles.count < 50 { windowTitles.append(t) }
    }

    // MARK: start / pause / resume / switch content

    func start(filter: SCContentFilter, display: SCDisplay, completion: @escaping (Error?) -> Void) {
        displayID = display.displayID
        let config = Self.configuration(for: display, settings: settings)
        let stream = SCStream(filter: filter, configuration: config, delegate: self)
        do {
            try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue)
            if settings.mic {
                if #available(macOS 15.0, *) {
                    try stream.addStreamOutput(self, type: .microphone, sampleHandlerQueue: queue)
                }
            }
        } catch {
            completion(error)
            return
        }
        self.stream = stream
        stream.startCapture { error in
            DispatchQueue.main.async { completion(error) }
        }
    }

    /// The same clip, other windows (a Gmail window opened, or one left Gmail).
    /// `completion(true)` on the main queue once the stream shows only them.
    func update(filter: SCContentFilter, completion: @escaping (Bool) -> Void) {
        guard let stream else {
            completion(false)
            return
        }
        stream.updateContentFilter(filter) { error in
            if let error { appendLog("updateContentFilter failed: \(error.localizedDescription)") }
            DispatchQueue.main.async { completion(error == nil) }
        }
    }

    func pause() { queue.async { self.paused = true } }

    func resume() {
        queue.async {
            self.paused = false
            self.resyncAfterPause = true
        }
    }

    /// Stop the stream, finish the file and hand back the clip's info, or nil
    /// when not one frame was written (the file is removed).
    func finish(device: String, completion: @escaping (ClipInfo?) -> Void) {
        let stream = self.stream
        self.stream = nil
        let done: () -> Void = {
            self.queue.async { self.finishWriting(device: device, completion: completion) }
        }
        if let stream {
            stream.stopCapture { _ in done() }
        } else {
            done()
        }
    }

    private func finishWriting(device: String, completion: @escaping (ClipInfo?) -> Void) {
        finished = true
        guard let writer, writer.status == .writing, lastVideoPTS.isValid else {
            if writer?.status == .writing { writer?.cancelWriting() }
            if let writer, writer.status == .failed {
                appendLog("clip \(name) failed: \(writer.error?.localizedDescription ?? "unknown error")")
            }
            try? FileManager.default.removeItem(at: fileURL)
            DispatchQueue.main.async { completion(nil) }
            return
        }
        videoInput?.markAsFinished()
        audioInput?.markAsFinished()
        let duration = lastVideoPTS.isValid && sessionStart.isValid ? (lastVideoPTS - sessionStart) : .zero
        writer.endSession(atSourceTime: lastVideoPTS)
        writer.finishWriting {
            let ok = writer.status == .completed
            if !ok {
                appendLog("clip \(self.name) did not finish: \(writer.error?.localizedDescription ?? "unknown error")")
                try? FileManager.default.removeItem(at: self.fileURL)
            }
            let bytes = (try? FileManager.default.attributesOfItem(atPath: self.fileURL.path)[.size] as? Int) ?? 0
            let info = ClipInfo(
                name: self.name, app: self.app, bundleId: self.bundleId,
                windowTitle: self.windowTitles.first ?? "", windowTitles: self.windowTitles,
                startedAt: self.startedAt, endedAt: Date(),
                durationMs: Int((CMTimeGetSeconds(duration) * 1000).rounded()),
                device: device, width: self.frameSize.width, height: self.frameSize.height,
                fps: self.settings.fps, codec: self.settings.codec, bytes: bytes,
                mode: self.settings.mode
            )
            DispatchQueue.main.async { completion(ok ? info : nil) }
        }
    }

    // MARK: SCStreamOutput

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard sampleBuffer.isValid, !paused, !finished else { return }
        if type == .screen {
            handleVideo(sampleBuffer)
        } else if #available(macOS 15.0, *), type == .microphone {
            handleAudio(sampleBuffer)
        }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        appendLog("stream stopped: \(error.localizedDescription)")
        DispatchQueue.main.async { self.onStreamStopped?(error) }
    }

    private func handleVideo(_ sampleBuffer: CMSampleBuffer) {
        // Only complete frames carry an image; idle/blank frames are skipped.
        guard
            let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false)
                as? [[SCStreamFrameInfo: Any]],
            let rawStatus = attachments.first?[.status] as? Int,
            let status = SCFrameStatus(rawValue: rawStatus), status == .complete,
            let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer)
        else { return }

        let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
        if writer == nil {
            do {
                try makeWriter(width: CVPixelBufferGetWidth(pixelBuffer), height: CVPixelBufferGetHeight(pixelBuffer))
            } catch {
                appendLog("cannot open \(fileURL.lastPathComponent): \(error.localizedDescription)")
                return
            }
            writer?.startSession(atSourceTime: pts)
            sessionStart = pts
        }
        if resyncAfterPause, lastVideoPTS.isValid {
            // Cut the time spent away out of the clip: the next frame lands
            // one frame after the last one written.
            let frame = CMTime(value: 1, timescale: CMTimeScale(max(settings.fps, 1)))
            let gap = (pts - offset) - lastVideoPTS - frame
            if gap > .zero { offset = offset + gap }
        }
        resyncAfterPause = false
        guard let input = videoInput, input.isReadyForMoreMediaData,
              let adjusted = retimed(sampleBuffer, by: offset) else { return }
        let newPTS = pts - offset
        if lastVideoPTS.isValid, newPTS <= lastVideoPTS { return }
        if input.append(adjusted) {
            lastVideoPTS = newPTS
        } else if writer?.status == .failed, !reportedFailure {
            reportedFailure = true
            let why = writer?.error?.localizedDescription ?? "the file could not be written"
            DispatchQueue.main.async { self.onWriterFailed?(why) }
        }
        if !reachedMax, CMTimeGetSeconds(lastVideoPTS - sessionStart) >= settings.maxMinutes * 60 {
            reachedMax = true
            DispatchQueue.main.async { self.onReachedMax?() }
        }
    }

    private func handleAudio(_ sampleBuffer: CMSampleBuffer) {
        guard writer != nil, sessionStart.isValid, !resyncAfterPause,
              let input = audioInput, input.isReadyForMoreMediaData,
              let adjusted = retimed(sampleBuffer, by: offset) else { return }
        if CMSampleBufferGetPresentationTimeStamp(adjusted) < sessionStart { return }
        input.append(adjusted)
    }

    private func makeWriter(width: Int, height: Int) throws {
        // Names are unique (ms + a random part): an existing file is never overwritten.
        if FileManager.default.fileExists(atPath: fileURL.path) {
            throw RecorderError.writer("\(fileURL.lastPathComponent) exists already")
        }
        let writer = try AVAssetWriter(outputURL: fileURL, fileType: .mp4)
        // Fragments every 10 s: a crash leaves a file playable up to the last one.
        writer.movieFragmentInterval = CMTime(seconds: 10, preferredTimescale: 600)
        let hevc = settings.codec == "hevc"
        // Screen content compresses well: ~0.05 bit per pixel per frame for
        // H.264 (1080p at 30 fps is about 3 Mbit/s, 1.4 GB an hour), less
        // for HEVC.
        let bitsPerPixel = hevc ? 0.03 : 0.05
        let bitrate = Int(Double(width * height * settings.fps) * bitsPerPixel)
        let video = AVAssetWriterInput(mediaType: .video, outputSettings: [
            AVVideoCodecKey: hevc ? AVVideoCodecType.hevc : AVVideoCodecType.h264,
            AVVideoWidthKey: width,
            AVVideoHeightKey: height,
            AVVideoCompressionPropertiesKey: [
                AVVideoAverageBitRateKey: max(bitrate, 500_000),
                AVVideoExpectedSourceFrameRateKey: settings.fps,
                AVVideoMaxKeyFrameIntervalKey: settings.fps * 2,
            ] as [String: Any],
        ])
        video.expectsMediaDataInRealTime = true
        guard writer.canAdd(video) else { throw RecorderError.writer("the writer refused the video track") }
        writer.add(video)
        if settings.mic {
            let audio = AVAssetWriterInput(mediaType: .audio, outputSettings: [
                AVFormatIDKey: kAudioFormatMPEG4AAC,
                AVSampleRateKey: 48_000,
                AVNumberOfChannelsKey: 1,
                AVEncoderBitRateKey: 96_000,
            ])
            audio.expectsMediaDataInRealTime = true
            if writer.canAdd(audio) {
                writer.add(audio)
                audioInput = audio
            }
        }
        guard writer.startWriting() else {
            throw RecorderError.writer(writer.error?.localizedDescription ?? "startWriting failed")
        }
        self.writer = writer
        self.videoInput = video
        self.frameSize = (width, height)
    }

    // MARK: helpers

    static func configuration(for display: SCDisplay, settings: RecorderSettings) -> SCStreamConfiguration {
        let config = SCStreamConfiguration()
        let scale = backingScale(of: display.displayID)
        var width = Double(display.width) * scale
        var height = Double(display.height) * scale
        let maxHeight = Double(settings.maxHeight)
        if height > maxHeight {
            width = width * maxHeight / height
            height = maxHeight
        }
        // H.264 and HEVC want even sizes.
        config.width = max(2, Int(width) & ~1)
        config.height = max(2, Int(height) & ~1)
        config.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(max(settings.fps, 1)))
        config.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        config.showsCursor = true
        config.queueDepth = 6
        if #available(macOS 15.0, *) {
            config.captureMicrophone = settings.mic
        }
        return config
    }

    private static func backingScale(of displayID: CGDirectDisplayID) -> Double {
        for screen in NSScreen.screens {
            let number = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber
            if number?.uint32Value == displayID { return Double(screen.backingScaleFactor) }
        }
        return 1
    }
}

enum RecorderError: Error, LocalizedError {
    case writer(String)
    var errorDescription: String? {
        switch self {
        case .writer(let message): return message
        }
    }
}

/// The same samples, `offset` earlier.
func retimed(_ sampleBuffer: CMSampleBuffer, by offset: CMTime) -> CMSampleBuffer? {
    if offset == .zero { return sampleBuffer }
    var count: CMItemCount = 0
    guard CMSampleBufferGetSampleTimingInfoArray(sampleBuffer, entryCount: 0, arrayToFill: nil, entriesNeededOut: &count) == noErr,
          count > 0 else { return nil }
    var timing = [CMSampleTimingInfo](repeating: CMSampleTimingInfo(), count: count)
    guard CMSampleBufferGetSampleTimingInfoArray(sampleBuffer, entryCount: count, arrayToFill: &timing, entriesNeededOut: &count) == noErr
    else { return nil }
    for i in 0..<count {
        timing[i].presentationTimeStamp = timing[i].presentationTimeStamp - offset
        if timing[i].decodeTimeStamp.isValid {
            timing[i].decodeTimeStamp = timing[i].decodeTimeStamp - offset
        }
    }
    var out: CMSampleBuffer?
    guard CMSampleBufferCreateCopyWithNewTiming(
        allocator: kCFAllocatorDefault,
        sampleBuffer: sampleBuffer,
        sampleTimingEntryCount: count,
        sampleTimingArray: &timing,
        sampleBufferOut: &out
    ) == noErr else { return nil }
    return out
}
