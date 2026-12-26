import Foundation

/// Consumi letti da powermetrics (solo con sudo). Senza, resta tutto vuoto.
final class PowerMeter {
    private var process: Process?
    private let lock = NSLock()
    private var buffer = ""
    private var samples: [String: [Double]] = [:]

    var available: Bool { process != nil }

    init() {
        guard getuid() == 0 else { return }
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/powermetrics")
        p.arguments = ["--samplers", "cpu_power,gpu_power", "-i", "2000"]
        let pipe = Pipe()
        p.standardOutput = pipe
        p.standardError = FileHandle.nullDevice
        pipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if let self, let text = String(data: data, encoding: .utf8) { self.consume(text) }
        }
        do {
            try p.run()
            process = p
        } catch {
            print("powermetrics non parte: \(error.localizedDescription)")
        }
    }

    private func consume(_ text: String) {
        lock.lock()
        defer { lock.unlock() }
        buffer += text
        var lines = buffer.components(separatedBy: "\n")
        buffer = lines.removeLast()
        for line in lines {
            // Righe come «ANE Power: 123 mW».
            for key in ["CPU Power", "GPU Power", "ANE Power"] where line.hasPrefix(key + ":") {
                let parts = line.split(separator: " ")
                if parts.count >= 2, let mw = Double(parts[parts.count - 2]) {
                    samples[String(key.prefix(3)), default: []].append(mw / 1000)
                }
            }
        }
    }

    /// Watt medi dall'ultima chiamata.
    func take() -> [String: Double] {
        lock.lock()
        defer { lock.unlock() }
        let out = samples.mapValues { $0.reduce(0, +) / Double($0.count) }
        samples = [:]
        return out
    }

    func stop() {
        process?.terminate()
        process = nil
    }
}
