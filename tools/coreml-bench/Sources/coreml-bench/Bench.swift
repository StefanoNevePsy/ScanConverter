import CoreML
import Foundation

let usage = """
coreml-bench — prova i modelli Core ML e li confronta con i riferimenti.

  coreml-bench [--dir CARTELLA]            tempi, errori, dove gira (CPU/GPU/Neural Engine)
  coreml-bench --sustained 10              lavora per 10 minuti per ogni motore e segue il calore
  sudo coreml-bench --sustained 10         come sopra, con anche i consumi in watt

Opzioni:
  --dir CARTELLA     contiene models/ e refs/ (predefinita: quella del programma)
  --units LISTA      cpu,gpu,ane,all (predefinito: tutti; in --sustained: ane,gpu)
  --models LISTA     layout_encoder,layout_decoder,vision
  --llama URL        llama-server già acceso, es. http://127.0.0.1:8080 (GPU, llama.cpp)
  --pause MINUTI     pausa per raffreddare fra due prove lunghe (predefinita 3)
  --repeat N         misure per ingresso (predefinito 7)
  --json FILE        dove scrivere i risultati (predefinito risultati.json)
"""

struct Options {
    var dir = URL(fileURLWithPath: CommandLine.arguments[0]).resolvingSymlinksInPath().deletingLastPathComponent()
    var units: [String]?
    var models = ["layout_encoder", "layout_decoder", "vision"]
    var llama: String?
    var sustained: Double = 0
    var pause: Double = 3
    var repeats = 7
    var json = "risultati.json"

    static func parse() -> Options {
        var o = Options()
        var args = Array(CommandLine.arguments.dropFirst())
        while !args.isEmpty {
            let key = args.removeFirst()
            if key == "--help" || key == "-h" { print(usage); exit(0) }
            if args.isEmpty { print("manca il valore di \(key)\n\(usage)"); exit(2) }
            let value = args.removeFirst()
            switch key {
            case "--dir": o.dir = URL(fileURLWithPath: value)
            case "--units": o.units = value.split(separator: ",").map(String.init)
            case "--models": o.models = value.split(separator: ",").map(String.init)
            case "--llama": o.llama = value
            case "--sustained": o.sustained = Double(value) ?? 10
            case "--pause": o.pause = Double(value) ?? 3
            case "--repeat": o.repeats = max(1, Int(value) ?? 7)
            case "--json": o.json = value
            default: print("opzione sconosciuta: \(key)\n\(usage)"); exit(2)
            }
        }
        return o
    }
}

let allUnits: [(key: String, label: String, value: MLComputeUnits)] = [
    ("cpu", "solo CPU", .cpuOnly),
    ("gpu", "CPU+GPU", .cpuAndGPU),
    ("ane", "CPU+Neural Engine", .cpuAndNeuralEngine),
    ("all", "tutto", .all),
]

func configuration(_ units: MLComputeUnits, function: String?) -> MLModelConfiguration {
    let c = MLModelConfiguration()
    c.computeUnits = units
    if let function { c.functionName = function }
    return c
}

/// Compila il .mlpackage una volta sola e tiene il .mlmodelc accanto.
func compiled(_ name: String, in dir: URL) async throws -> URL {
    let fm = FileManager.default
    let package = dir.appendingPathComponent("models/\(name).mlpackage")
    let target = dir.appendingPathComponent("models/\(name).mlmodelc")
    if fm.fileExists(atPath: target.path) { return target }
    let temp = try await MLModel.compileModel(at: package)
    try fm.moveItem(at: temp, to: target)
    return target
}

// MARK: - Piano di calcolo (dove Core ML intende far girare le operazioni)

struct Share {
    var operations: [String: Int] = [:]
    var cost: [String: Double] = [:]

    var text: String {
        let n = max(1, operations.values.reduce(0, +))
        let total = cost.values.reduce(0, +)
        func pct(_ key: String) -> String {
            let ops = 100 * Double(operations[key] ?? 0) / Double(n)
            if total <= 0 { return String(format: "%@ %.0f%% op", key, ops) }
            return String(format: "%@ %.0f%% (%.0f%% op)", key, 100 * (cost[key] ?? 0) / total, ops)
        }
        return ["ANE", "GPU", "CPU"].map(pct).joined(separator: ", ")
    }
}

func walk(_ block: MLModelStructure.Program.Block, plan: MLComputePlan, into share: inout Share) {
    for op in block.operations {
        if let usage = plan.deviceUsage(for: op) {
            let key: String
            switch usage.preferred {
            case .neuralEngine: key = "ANE"
            case .gpu: key = "GPU"
            default: key = "CPU"
            }
            share.operations[key, default: 0] += 1
            share.cost[key, default: 0] += plan.estimatedCost(of: op)?.weight ?? 0
        }
        for inner in op.blocks { walk(inner, plan: plan, into: &share) }
    }
}

func computeShare(_ url: URL, units: MLComputeUnits, function: String?) async -> Share? {
    do {
        let plan = try await MLComputePlan.load(contentsOf: url, configuration: configuration(units, function: function))
        guard case .program(let program) = plan.modelStructure,
              let f = program.functions[function ?? "main"] ?? program.functions.values.first else { return nil }
        var share = Share()
        walk(f.block, plan: plan, into: &share)
        return share
    } catch {
        print("  piano di calcolo non disponibile: \(error.localizedDescription)")
        return nil
    }
}

// MARK: - Prova breve

struct Row: Encodable {
    var model: String
    var function: String
    var units: String
    var input: String
    var loadSeconds: Double
    var firstMs: Double
    var medianMs: Double
    var check: String
    var ok: Bool
    var share: String
}

func quickRun(_ o: Options, _ manifest: Manifest) async -> [Row] {
    var rows: [Row] = []
    let refs = o.dir.appendingPathComponent("refs")
    let units = allUnits.filter { (o.units ?? allUnits.map(\.key)).contains($0.key) }
    for name in o.models {
        let cases = manifest.cases.filter { $0.model == name }
        if cases.isEmpty { continue }
        let url: URL
        do {
            url = try await compiled(name, in: o.dir)
        } catch {
            print("\(name): non si compila: \(error.localizedDescription)")
            rows.append(Row(model: name, function: "", units: "", input: "", loadSeconds: 0, firstMs: 0,
                            medianMs: 0, check: "non si compila: \(error.localizedDescription)", ok: false, share: ""))
            continue
        }
        var functions: [String?] = []
        for c in cases where !functions.contains(c.function) { functions.append(c.function) }
        for function in functions {
            for unit in units {
                let tag = "\(name) \(function ?? "") [\(unit.label)]"
                print("\(tag)…")
                fflush(stdout)
                do {
                    let t0 = now()
                    let model = try MLModel(contentsOf: url, configuration: configuration(unit.value, function: function))
                    let load = now() - t0
                    let share = await computeShare(url, units: unit.value, function: function)
                    var first = true
                    for c in cases where c.function == function {
                        let input = try inputProvider(c, refs: refs)
                        var t = now()
                        var output = try run(model, input)
                        let firstMs = (now() - t) * 1000
                        var times: [Double] = []
                        let began = now()
                        while times.count < o.repeats && (times.isEmpty || now() - began < 20) {
                            t = now()
                            output = try run(model, input)
                            times.append((now() - t) * 1000)
                        }
                        let cmp = try compare(c, output: output, refs: refs)
                        rows.append(Row(model: name, function: function ?? "", units: unit.label, input: c.name,
                                        loadSeconds: first ? load : 0, firstMs: firstMs, medianMs: median(times),
                                        check: cmp.text, ok: cmp.ok, share: share?.text ?? "n.d."))
                        print(String(format: "  %@: %.0f ms (primo %.0f) — %@", c.name, median(times), firstMs, cmp.text))
                        first = false
                    }
                } catch {
                    print("  ERRORE: \(error.localizedDescription)")
                    rows.append(Row(model: name, function: function ?? "", units: unit.label, input: "", loadSeconds: 0,
                                    firstMs: 0, medianMs: 0, check: "errore: \(error.localizedDescription)",
                                    ok: false, share: ""))
                }
            }
        }
    }
    return rows
}

struct LlamaRow: Encodable {
    var input: String
    var encodeMs: Double
    var readSeconds: Double
    var tokens: Int
    var characterError: Double
}

func llamaQuick(_ o: Options, _ manifest: Manifest) async -> [LlamaRow] {
    guard let base = o.llama else { return [] }
    let client = LlamaClient(base: base)
    let refs = o.dir.appendingPathComponent("refs")
    var rows: [LlamaRow] = []
    for c in manifest.cases where c.model == "vision" {
        guard let png = c.png, let text = c.text else { continue }
        do {
            let encode = try await client.read(png: refs.appendingPathComponent(png), maxTokens: 1)
            let full = try await client.read(png: refs.appendingPathComponent(png), maxTokens: 1024)
            rows.append(LlamaRow(input: c.name, encodeMs: encode.promptMs, readSeconds: full.wall,
                                 tokens: full.tokens, characterError: characterErrorRate(full.text, text)))
        } catch {
            print("llama.cpp \(c.name): \(error.localizedDescription)")
        }
    }
    return rows
}

// MARK: - Prova lunga

struct Window: Encodable {
    var engine: String
    var second: Int
    var items: Int
    var medianMs: Double
    var thermal: String
    var watts: [String: Double]
}

/// Un giro di lavoro ripetuto per N minuti; ogni 30 secondi una riga.
func loop(engine: String, minutes: Double, meter: PowerMeter, step: (Int) async throws -> Void) async -> [Window] {
    var windows: [Window] = []
    _ = meter.take()
    let start = now()
    var windowStart = start
    var times: [Double] = []
    var i = 0
    print("\n== \(engine): \(minutes) minuti ==")
    while now() - start < minutes * 60 {
        let t = now()
        do {
            try await step(i)
        } catch {
            print("  ERRORE: \(error.localizedDescription)")
            break
        }
        times.append((now() - t) * 1000)
        i += 1
        if now() - windowStart >= 30 || now() - start >= minutes * 60 {
            let watts = meter.take()
            let w = Window(engine: engine, second: Int(now() - start), items: times.count,
                           medianMs: median(times), thermal: thermalName(), watts: watts)
            windows.append(w)
            let power = watts.sorted { $0.key < $1.key }.map { String(format: "%@ %.1f W", $0.key, $0.value) }
            print(String(format: "  %4d s: %4d ritagli, mediana %.0f ms, calore %@ %@",
                         w.second, w.items, w.medianMs, w.thermal, power.joined(separator: " ")))
            fflush(stdout)
            windowStart = now()
            times = []
        }
    }
    return windows
}

func sustainedRun(_ o: Options, _ manifest: Manifest) async -> [Window] {
    let refs = o.dir.appendingPathComponent("refs")
    let cases = manifest.cases.filter { $0.model == "vision" }
    if cases.isEmpty { print("Nessun ritaglio di prova in refs/."); return [] }
    let meter = PowerMeter()
    defer { meter.stop() }
    if !meter.available { print("Senza sudo: niente watt, solo velocità e stato termico.") }
    var windows: [Window] = []
    var engines = o.units ?? ["ane", "gpu"]
    if o.llama != nil { engines.append("llama") }
    for (n, key) in engines.enumerated() {
        if n > 0 && o.pause > 0 {
            print("\nPausa di \(o.pause) minuti per raffreddare (calore ora: \(thermalName()))…")
            fflush(stdout)
            try? await Task.sleep(nanoseconds: UInt64(o.pause * 60 * 1e9))
        }
        if key == "llama", let base = o.llama {
            let client = LlamaClient(base: base)
            let pngs = cases.compactMap(\.png).map { refs.appendingPathComponent($0) }
            windows += await loop(engine: "llama.cpp GPU (codifica)", minutes: o.sustained, meter: meter) { i in
                _ = try await client.read(png: pngs[i % pngs.count], maxTokens: 1)
            }
        } else if let unit = allUnits.first(where: { $0.key == key }) {
            do {
                let url = try await compiled("vision", in: o.dir)
                var models: [String: MLModel] = [:]
                var inputs: [MLFeatureProvider] = []
                for c in cases {
                    let f = c.function ?? "main"
                    if models[f] == nil {
                        models[f] = try MLModel(contentsOf: url, configuration: configuration(unit.value, function: c.function))
                    }
                    inputs.append(try inputProvider(c, refs: refs))
                }
                windows += await loop(engine: "Core ML \(unit.label)", minutes: o.sustained, meter: meter) { i in
                    let c = cases[i % cases.count]
                    _ = try run(models[c.function ?? "main"]!, inputs[i % cases.count])
                }
            } catch {
                print("Core ML \(unit.label): \(error.localizedDescription)")
            }
        }
    }
    return windows
}

/// La versione sincrona di prediction, anche dentro un contesto asincrono.
func run(_ model: MLModel, _ input: MLFeatureProvider) throws -> MLFeatureProvider {
    try model.prediction(from: input)
}

// MARK: - Avvio

struct Report: Encodable {
    var machine: [String: String]
    var quick: [Row]
    var llama: [LlamaRow]
    var sustained: [Window]
}

@main
struct Bench {
    static func main() async {
        let o = Options.parse()
        let manifest: Manifest
        do {
            let data = try Data(contentsOf: o.dir.appendingPathComponent("refs/manifest.json"))
            manifest = try JSONDecoder().decode(Manifest.self, from: data)
        } catch {
            print("Non trovo refs/manifest.json in \(o.dir.path): \(error.localizedDescription)")
            exit(1)
        }
        let hasANE = MLModel.availableComputeDevices.contains { device in
            if case .neuralEngine = device { return true }
            return false
        }
        let virtual = sysctlInt("kern.hv_vmm_present") == 1
        let machine = [
            "macos": ProcessInfo.processInfo.operatingSystemVersionString,
            "memoria_gb": String(ProcessInfo.processInfo.physicalMemory / 1_073_741_824),
            "neural_engine": hasANE ? "presente" : "ASSENTE",
            "macchina_virtuale": virtual ? "sì" : "no",
            "calore_iniziale": thermalName(),
        ]
        print("Computer: \(machine.sorted { $0.key < $1.key }.map { "\($0.key)=\($0.value)" }.joined(separator: ", "))")
        if !hasANE {
            print("""
            ATTENZIONE: qui non c'è il Neural Engine\(virtual ? " (macchina virtuale)" : "").
            Le righe «Neural Engine» girano sul processore: valgono come controllo di
            correttezza, NON come misura di velocità del Neural Engine.
            """)
        }

        var quick: [Row] = []
        var llama: [LlamaRow] = []
        var sustained: [Window] = []
        if o.sustained > 0 {
            sustained = await sustainedRun(o, manifest)
        } else {
            quick = await quickRun(o, manifest)
            llama = await llamaQuick(o, manifest)
        }
        summary(quick, llama, sustained)

        let report = Report(machine: machine, quick: quick, llama: llama, sustained: sustained)
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        encoder.nonConformingFloatEncodingStrategy = .convertToString(positiveInfinity: "inf",
                                                                      negativeInfinity: "-inf", nan: "nan")
        do {
            try encoder.encode(report).write(to: URL(fileURLWithPath: o.json))
            print("\nRisultati completi in \(o.json)")
        } catch {
            print("Non riesco a scrivere \(o.json): \(error.localizedDescription)")
        }
        // Errore d'uscita solo se qualcosa non si carica o dà numeri sbagliati.
        exit(quick.contains { !$0.ok } ? 1 : 0)
    }
}

func pad(_ s: String, _ n: Int) -> String {
    s.count >= n ? String(s.prefix(n)) : s + String(repeating: " ", count: n - s.count)
}

func summary(_ quick: [Row], _ llama: [LlamaRow], _ sustained: [Window]) {
    if !quick.isEmpty {
        print("\nRIASSUNTO (tempi in millisecondi; «mediana» è il tempo tipico)\n")
        let header = [pad("modello", 28), pad("motore", 19), pad("ingresso", 11), pad("carico s", 10),
                      pad("primo", 9), pad("mediana", 9), "esito e confronto col riferimento"]
        print(header.joined())
        for r in quick {
            let load = r.loadSeconds > 0 ? String(format: "%.1f", r.loadSeconds) : ""
            let cells: [String] = [pad("\(r.model) \(r.function)", 28), pad(r.units, 19), pad(r.input, 11),
                                   pad(load, 10), pad(String(format: "%.0f", r.firstMs), 9),
                                   pad(String(format: "%.0f", r.medianMs), 9), (r.ok ? "OK " : "NO ") + r.check]
            print(cells.joined())
        }
        print("\nDove Core ML prevede di eseguire il lavoro (costo stimato, poi numero di operazioni):")
        var seen: Set<String> = []
        for r in quick where !r.share.isEmpty {
            let key = "\(r.model) \(r.function) [\(r.units)]"
            if seen.insert(key).inserted { print("  \(pad(key, 48)) \(r.share)") }
        }
    }
    if !llama.isEmpty {
        print("\nllama.cpp sulla GPU (confronto):")
        for r in llama {
            print(String(format: "  %@ codifica+avvio %.0f ms, lettura intera %.1f s (%d token), errore sui caratteri %.1f%%",
                         pad(r.input, 11), r.encodeMs, r.readSeconds, r.tokens, r.characterError * 100))
        }
    }
    if !sustained.isEmpty {
        print("\nPROVA LUNGA (ritagli ogni 30 secondi: se l'ultima cifra cala, il Mac sta rallentando)\n")
        var engines: [String] = []
        for w in sustained where !engines.contains(w.engine) { engines.append(w.engine) }
        for engine in engines {
            let w = sustained.filter { $0.engine == engine }
            // Le finestre incomplete in coda falserebbero il confronto.
            let full = w.count > 1 && w.last!.second - w[w.count - 2].second < 25 ? Array(w.dropLast()) : w
            guard let first = full.first, let last = full.last else { continue }
            let drop = 100 * (1 - Double(last.items) / Double(max(1, first.items)))
            let total = w.reduce(0) { $0 + $1.items }
            var line = "  \(pad(engine, 30)) inizio \(first.items), fine \(last.items) (calo \(Int(drop.rounded()))%), "
            line += "totale \(total), calore finale \(w.last!.thermal)"
            let watts = w.map { $0.watts.values.reduce(0, +) }.filter { $0 > 0 }
            if !watts.isEmpty {
                let mean = watts.reduce(0, +) / Double(watts.count)
                let seconds = Double(w.last!.second)
                line += String(format: ", %.1f W medi, %.1f J a ritaglio", mean, mean * seconds / Double(max(1, total)))
            }
            print(line)
        }
    }
}
