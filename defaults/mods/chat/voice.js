// Native Voice Input (Dictation) and Read Aloud (TTS) helpers for Herdr Chat.
// Uses macOS Speech + AVFoundation (compiled lazily once), macOS `say`,
// Linux `spd-say`/`espeak-ng`, and Windows PowerShell SpeechSynthesizer.

export const TTS_RATES = [1, 1.25, 1.5, 2];

export function nextTtsRate(current = 1) {
  const idx = TTS_RATES.indexOf(current);
  return TTS_RATES[(idx + 1) % TTS_RATES.length];
}

export function cleanTextForSpeech(markdown) {
  let s = String(markdown ?? "");
  // Replace fenced code blocks with a brief spoken marker.
  s = s.replace(/```[^\n]*\n[\s\S]*?```/g, " code block. ");
  // Strip images, keep link labels, strip inline markup.
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
  s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  s = s.replace(/https?:\/\/\S+/g, "link");
  s = s.replace(/^#{1,6}\s+/gm, "");
  s = s.replace(/^>\s?/gm, "");
  s = s.replace(/[`*_~|]+/g, " ");
  s = s.replace(/<[^>]+>/g, " ");
  s = s.replace(/\s+/g, " ").trim();
  return s.slice(0, 6000);
}

export function buildTtsInvocation(rawText, platform = "macos", rate = 1) {
  const text = cleanTextForSpeech(rawText);
  if (!text) return null;
  const clampedRate = Math.max(0.5, Math.min(2.5, Number(rate) || 1));

  if (platform === "macos") {
    const wpm = Math.round(185 * clampedRate);
    return {
      command: "say",
      args: ["-r", String(wpm), text],
      stdin: undefined,
      shell: false,
    };
  }

  if (platform === "windows") {
    const psRate = Math.max(-10, Math.min(10, Math.round((clampedRate - 1) * 5)));
    const script = [
      "Add-Type -AssemblyName System.Speech;",
      "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer;",
      `$s.Rate = ${psRate};`,
      "$t = [Console]::In.ReadToEnd();",
      "if ($t) { $s.Speak($t); }",
    ].join(" ");
    return {
      command: "powershell.exe",
      args: ["-NoProfile", "-Command", script],
      stdin: text,
      shell: false,
    };
  }

  // Linux fallback: spd-say or espeak-ng / espeak
  const wpm = Math.round(170 * clampedRate);
  const spdRate = Math.max(-100, Math.min(100, Math.round((clampedRate - 1) * 60)));
  return {
    command: "sh",
    args: [
      "-c",
      `text=$(cat); if command -v spd-say >/dev/null 2>&1; then spd-say -w -r ${spdRate} "$text"; elif command -v espeak-ng >/dev/null 2>&1; then espeak-ng -s ${wpm} "$text"; elif command -v espeak >/dev/null 2>&1; then espeak -s ${wpm} "$text"; else echo "No TTS engine found (install spd-say or espeak-ng)" >&2; exit 1; fi`,
    ],
    stdin: text,
    shell: false,
  };
}

export const MACOS_DICTATION_SWIFT = `import Foundation
import AVFoundation
import Speech

func emit(_ dict: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: dict),
       let line = String(data: data, encoding: .utf8) {
        print(line)
        fflush(stdout)
    }
}

let semaphore = DispatchSemaphore(value: 0)
var authStatus: SFSpeechRecognizerAuthorizationStatus = .notDetermined
SFSpeechRecognizer.requestAuthorization { status in
    authStatus = status
    semaphore.signal()
}
semaphore.wait()

guard authStatus == .authorized else {
    emit(["kind": "error", "message": "Speech recognition permission denied. Enable Herdr in System Settings > Privacy & Security > Speech Recognition."])
    exit(1)
}

guard let recognizer = SFSpeechRecognizer(locale: Locale.current) ?? SFSpeechRecognizer(locale: Locale(identifier: "en-US")),
      recognizer.isAvailable else {
    emit(["kind": "error", "message": "Speech recognizer is currently unavailable on this Mac."])
    exit(1)
}

let audioEngine = AVAudioEngine()
let request = SFSpeechAudioBufferRecognitionRequest()
request.shouldReportPartialResults = true
if #available(macOS 13.0, *) {
    request.addsPunctuation = true
}

var lastText = ""
var lastLevelTime = Date.distantPast

let inputNode = audioEngine.inputNode
let format = inputNode.outputFormat(forBus: 0)
inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
    request.append(buffer)
    let now = Date()
    if now.timeIntervalSince(lastLevelTime) >= 0.08, let channelData = buffer.floatChannelData?[0] {
        lastLevelTime = now
        let count = Int(buffer.frameLength)
        if count > 0 {
            var sum: Float = 0
            for i in 0..<count { sum += channelData[i] * channelData[i] }
            let rms = min(1.0, sqrt(sum / Float(count)) * 6.0)
            emit(["kind": "level", "rms": Double(rms)])
        }
    }
}

let task = recognizer.recognitionTask(with: request) { result, error in
    if let result = result {
        let text = result.bestTranscription.formattedString
        lastText = text
        emit(["kind": result.isFinal ? "final" : "partial", "text": text])
        if result.isFinal {
            audioEngine.stop()
            inputNode.removeTap(onBus: 0)
            exit(0)
        }
    }
    if let error = error {
        if !lastText.isEmpty {
            emit(["kind": "final", "text": lastText])
            exit(0)
        }
        emit(["kind": "error", "message": error.localizedDescription])
        exit(1)
    }
}

signal(SIGTERM, SIG_IGN)
signal(SIGINT, SIG_IGN)
let termSource = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
let intSource = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
let stopHandler: () -> Void = {
    audioEngine.stop()
    inputNode.removeTap(onBus: 0)
    request.endAudio()
    if !lastText.isEmpty {
        emit(["kind": "final", "text": lastText])
    }
    task.cancel()
    exit(0)
}
termSource.setEventHandler(handler: stopHandler)
intSource.setEventHandler(handler: stopHandler)
termSource.resume()
intSource.resume()

do {
    audioEngine.prepare()
    try audioEngine.start()
    emit(["kind": "ready"])
    RunLoop.main.run()
} catch {
    emit(["kind": "error", "message": "Microphone error: \\(error.localizedDescription)"])
    exit(1)
}
`;

export function buildDictationInvocation(appHomeDir, platform = "macos") {
  if (platform === "macos") {
    const dir = `${String(appHomeDir || "/tmp").replace(/\/+$/, "")}/data/chat`;
    const src = `${dir}/herdr-dictate.swift`;
    const bin = `${dir}/herdr-dictate-v1`;
    const script = `
set -e
mkdir -p "$1"
if [ ! -x "$2" ]; then
  if ! command -v swiftc >/dev/null 2>&1; then
    printf '{"kind":"error","message":"swiftc not found; install Xcode Command Line Tools for macOS voice dictation."}\\n'
    exit 1
  fi
  cat > "$3"
  swiftc -O -framework Speech -framework AVFoundation "$3" -o "$2.tmp" 2>&1 || {
    printf '{"kind":"error","message":"Failed to compile macOS speech helper."}\\n'
    exit 1
  }
  mv -f "$2.tmp" "$2"
fi
exec "$2"
`;
    return {
      command: "sh",
      args: ["-c", script, "herdr-dictate", dir, bin, src],
      stdin: MACOS_DICTATION_SWIFT,
      shell: false,
    };
  }

  // Non-macOS: inform cleanly if no local dictation tool is configured
  return {
    command: "sh",
    args: [
      "-c",
      'printf \'{"kind":"error","message":"Built-in voice dictation is currently supported on macOS (Apple Speech)."}\\n\'; exit 1',
    ],
    stdin: undefined,
    shell: false,
  };
}

export function parseDictationEvent(rawLine) {
  const line = String(rawLine ?? "").trim();
  if (!line || !line.startsWith("{")) return null;
  try {
    const ev = JSON.parse(line);
    if (!ev || typeof ev !== "object" || typeof ev.kind !== "string") return null;
    if (ev.kind === "ready") return { kind: "ready" };
    if (ev.kind === "level") {
      const rms = Number(ev.rms ?? 0);
      return { kind: "level", rms: Number.isFinite(rms) ? Math.max(0, Math.min(1, rms)) : 0 };
    }
    if (ev.kind === "partial" || ev.kind === "final") {
      return { kind: ev.kind, text: String(ev.text ?? "").trim() };
    }
    if (ev.kind === "error") {
      return { kind: "error", message: String(ev.message ?? "Voice dictation failed").trim() };
    }
  } catch {}
  return null;
}

export function appendTranscriptToDraft(existingDraft, transcript) {
  const base = String(existingDraft ?? "");
  const addition = String(transcript ?? "").trim();
  if (!addition) return base;
  if (!base.trim()) return addition;
  const sep = /\s$/.test(base) ? "" : " ";
  return `${base}${sep}${addition}`;
}

export function formatVoiceElapsed(ms) {
  const totalSec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = String(totalSec % 60).padStart(2, "0");
  return `${min}:${sec}`;
}
