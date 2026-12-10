import Foundation

/// Готовые озвучка и видео приходят с сервера по подписанной ссылке:
/// Supabase Storage (как раньше) или Bunny CDN — старые результаты сервер
/// переносит в Bunny Storage (этап 2б). Зону Bunny не зашиваем: хост берём из
/// ссылки сервера и проверяем только домен Bunny CDN (*.b-cdn.net), как для
/// видео уроков и портфолио, плюс бакет в пути и токен подписи.
enum GenerationMediaURL {
    static let voiceBucket = "voice-generation-results"
    static let videoBucket = "video-generation-results"

    static func isSignedBunnyURL(_ url: URL, bucket: String) -> Bool {
        guard url.scheme?.lowercased() == "https",
              let host = url.host?.lowercased(),
              host.hasSuffix(".b-cdn.net"),
              host.count > ".b-cdn.net".count,
              url.user == nil,
              url.password == nil,
              url.port == nil || url.port == 443,
              url.path.hasPrefix("/\(bucket)/"),
              !url.path.contains(".."),
              let token = URLComponents(url: url, resolvingAgainstBaseURL: false)?
                .queryItems?
                .first(where: { $0.name == "token" })?
                .value,
              !token.isEmpty
        else {
            return false
        }
        return true
    }
}
