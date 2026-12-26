import Foundation

/// Riga di confronto: llama.cpp (Metal) tramite un llama-server già acceso.
struct LlamaReply {
    var text = ""
    var promptMs = 0.0
    var predictedMs = 0.0
    var tokens = 0
    var wall = 0.0
}

struct LlamaClient {
    let base: String

    func read(png: URL, maxTokens: Int) async throws -> LlamaReply {
        let image = try Data(contentsOf: png).base64EncodedString()
        let body: [String: Any] = [
            "temperature": 0,
            "max_tokens": maxTokens,
            "cache_prompt": false,
            "messages": [[
                "role": "user",
                "content": [
                    ["type": "image_url", "image_url": ["url": "data:image/png;base64," + image]],
                    ["type": "text", "text": "OCR:"],
                ],
            ]],
        ]
        var request = URLRequest(url: URL(string: base + "/v1/chat/completions")!)
        request.httpMethod = "POST"
        request.timeoutInterval = 900
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        let start = now()
        let (data, response) = try await URLSession.shared.data(for: request)
        var reply = LlamaReply()
        reply.wall = now() - start
        guard (response as? HTTPURLResponse)?.statusCode == 200,
              let json = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw NSError(domain: "llama", code: 1, userInfo: [NSLocalizedDescriptionKey:
                "llama-server ha risposto male: " + (String(data: data.prefix(200), encoding: .utf8) ?? "")])
        }
        if let choices = json["choices"] as? [[String: Any]],
           let message = choices.first?["message"] as? [String: Any] {
            reply.text = message["content"] as? String ?? ""
        }
        if let t = json["timings"] as? [String: Any] {
            reply.promptMs = (t["prompt_ms"] as? NSNumber)?.doubleValue ?? 0
            reply.predictedMs = (t["predicted_ms"] as? NSNumber)?.doubleValue ?? 0
            reply.tokens = (t["predicted_n"] as? NSNumber)?.intValue ?? 0
        }
        return reply
    }
}
