import CoreML
import Foundation

// MARK: - Riferimenti (generati da convert/make_refs.py)

struct TensorRef: Decodable {
    let file: String
    let shape: [Int]
}

struct Case: Decodable {
    let model: String
    let function: String?
    let name: String
    let check: String
    let inputs: [String: TensorRef]
    let outputs: [String: TensorRef]
    let grid: [Int]?
    let png: String?
    let text: String?
}

struct Manifest: Decodable {
    let cases: [Case]
}

func readFloats(_ url: URL) throws -> [Float] {
    let data = try Data(contentsOf: url)
    var out = [Float](repeating: 0, count: data.count / 4)
    _ = out.withUnsafeMutableBytes { data.copyBytes(to: $0) }
    return out
}

func inputProvider(_ c: Case, refs: URL) throws -> MLDictionaryFeatureProvider {
    var dict: [String: Any] = [:]
    for (name, ref) in c.inputs {
        let values = try readFloats(refs.appendingPathComponent(ref.file))
        dict[name] = MLMultiArray(MLShapedArray<Float>(scalars: values, shape: ref.shape))
    }
    return try MLDictionaryFeatureProvider(dictionary: dict)
}

func floats(_ provider: MLFeatureProvider, _ name: String) -> [Float]? {
    guard let array = provider.featureValue(for: name)?.multiArrayValue else { return nil }
    return MLShapedArray<Float>(converting: array).scalars
}

// MARK: - Confronto con i riferimenti

struct Detection {
    let label: Int
    let score: Float
    let box: [Float]  // x0, y0, x1, y1 in frazioni della pagina
}

/// logits [1,300,classi], boxes [1,300,10] = centro + quattro scarti d'angolo (+0,5).
func detections(logits: [Float], boxes: [Float], threshold: Float) -> [Detection] {
    let queries = 300
    let classes = logits.count / queries
    var out: [Detection] = []
    for q in 0..<queries {
        for c in 0..<classes {
            let score = 1 / (1 + exp(-logits[q * classes + c]))
            if score < threshold { continue }
            let b = q * 10
            var xs: [Float] = []
            var ys: [Float] = []
            for k in 0..<4 {
                xs.append(boxes[b] + boxes[b + 2 + 2 * k] - 0.5)
                ys.append(boxes[b + 1] + boxes[b + 3 + 2 * k] - 0.5)
            }
            out.append(Detection(label: c, score: score, box: [xs.min()!, ys.min()!, xs.max()!, ys.max()!]))
        }
    }
    return out
}

func iou(_ a: [Float], _ b: [Float]) -> Float {
    let w = max(0, min(a[2], b[2]) - max(a[0], b[0]))
    let h = max(0, min(a[3], b[3]) - max(a[1], b[1]))
    let inter = w * h
    let union = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter
    return union > 0 ? inter / union : 0
}

struct Comparison {
    var text = ""
    var ok = true
    var maxError: Double = 0
    var meanError: Double = 0
}

func compare(_ c: Case, output: MLFeatureProvider, refs: URL) throws -> Comparison {
    var result = Comparison()
    if c.check == "detections" {
        guard let logits = floats(output, "logits"), let boxes = floats(output, "boxes"),
              let l = c.outputs["logits"], let b = c.outputs["boxes"] else {
            return Comparison(text: "uscite mancanti", ok: false)
        }
        let expected = detections(logits: try readFloats(refs.appendingPathComponent(l.file)),
                                  boxes: try readFloats(refs.appendingPathComponent(b.file)), threshold: 0.35)
        // Soglia un po' più bassa sul risultato: un riquadro a 0,351 non è «perso» a 0,349.
        var got = detections(logits: logits, boxes: boxes, threshold: 0.30)
        var found = 0
        var maxBox: Float = 0
        var maxScore: Float = 0
        for e in expected {
            let candidates = got.indices.filter { got[$0].label == e.label }
            guard let best = candidates.max(by: { iou(got[$0].box, e.box) < iou(got[$1].box, e.box) }),
                  iou(got[best].box, e.box) > 0.9 else { continue }
            found += 1
            maxScore = max(maxScore, abs(got[best].score - e.score))
            for i in 0..<4 { maxBox = max(maxBox, abs(got[best].box[i] - e.box[i])) }
            got.remove(at: best)
        }
        let extra = got.filter { $0.score >= 0.40 }.count
        result.ok = found == expected.count && extra == 0
        result.maxError = Double(maxScore)
        result.text = String(format: "%d/%d riquadri, %d in più, bordo %.2f%%, punteggio %.3f",
                             found, expected.count, extra, maxBox * 100, maxScore)
        return result
    }

    var sum = 0.0
    var count = 0
    var minCosine = 1.0
    for (name, ref) in c.outputs {
        guard let got = floats(output, name) else { return Comparison(text: "uscita \(name) mancante", ok: false) }
        let expected = try readFloats(refs.appendingPathComponent(ref.file))
        if got.count != expected.count {
            return Comparison(text: "forma diversa per \(name)", ok: false)
        }
        if got.contains(where: { !$0.isFinite }) {
            return Comparison(text: "valori NaN/infiniti in \(name)", ok: false, maxError: .infinity)
        }
        // Per l'encoder visivo contano solo i token del ritaglio, non il riempimento.
        var ranges: [Range<Int>] = [0..<got.count]
        if c.check == "tokens", let g = c.grid {
            let (columns, rows, validColumns) = (g[0], g[1], g[2])
            let dim = got.count / ref.shape[1]
            ranges = []
            for r in 0..<rows {
                for col in 0..<validColumns {
                    let start = (r * columns + col) * dim
                    ranges.append(start..<(start + dim))
                }
            }
        }
        for range in ranges {
            var dot = 0.0, na = 0.0, nb = 0.0
            for i in range {
                let a = Double(got[i]), b = Double(expected[i])
                let d = abs(a - b)
                result.maxError = max(result.maxError, d)
                sum += d
                dot += a * b
                na += a * a
                nb += b * b
            }
            count += range.count
            if c.check == "tokens", na > 0, nb > 0 {
                minCosine = min(minCosine, dot / (na.squareRoot() * nb.squareRoot()))
            }
        }
    }
    result.meanError = count > 0 ? sum / Double(count) : 0
    result.text = String(format: "max %.2e medio %.2e", result.maxError, result.meanError)
    if c.check == "tokens" {
        result.text += String(format: " cos min %.5f", minCosine)
        result.ok = minCosine > 0.99
    } else {
        result.ok = result.meanError < 0.02
    }
    return result
}

// MARK: - Utilità

func now() -> Double { Double(DispatchTime.now().uptimeNanoseconds) / 1e9 }

func median(_ values: [Double]) -> Double {
    let s = values.sorted()
    return s.isEmpty ? 0 : s[s.count / 2]
}

func thermalName() -> String {
    switch ProcessInfo.processInfo.thermalState {
    case .nominal: return "normale"
    case .fair: return "tiepido"
    case .serious: return "CALDO"
    case .critical: return "CRITICO"
    @unknown default: return "?"
    }
}

func sysctlInt(_ name: String) -> Int {
    var value: Int32 = 0
    var size = MemoryLayout<Int32>.size
    return sysctlbyname(name, &value, &size, nil, 0) == 0 ? Int(value) : 0
}

/// Distanza di Levenshtein sul testo senza spazi doppi, divisa per la lunghezza attesa.
func characterErrorRate(_ got: String, _ expected: String) -> Double {
    func clean(_ s: String) -> [Character] {
        Array(s.split(whereSeparator: { $0.isWhitespace }).joined(separator: " "))
    }
    let a = clean(got), b = clean(expected)
    if b.isEmpty { return a.isEmpty ? 0 : 1 }
    var row = Array(0...b.count)
    for (i, ca) in a.enumerated() {
        var previous = row[0]
        row[0] = i + 1
        for (j, cb) in b.enumerated() {
            let current = row[j + 1]
            row[j + 1] = min(previous + (ca == cb ? 0 : 1), row[j] + 1, current + 1)
            previous = current
        }
    }
    return Double(row[b.count]) / Double(b.count)
}
