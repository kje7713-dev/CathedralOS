import Foundation

// MARK: - PublicSharingServiceConfiguration
// Central configuration for the public sharing backend.
// Set the `PublicSharingBaseURL` key in Info.plist (or a per-scheme .xcconfig)
// to point at your backend. Leaving the key absent or empty causes sharing
// operations to surface a clear "not configured" error.
//
// Example Info.plist entry:
//   <key>PublicSharingBaseURL</key>
//   <string>https://api.example.com</string>
//
// Derived endpoint paths are appended by the service at call time.

enum PublicSharingServiceConfiguration {

    /// Public sharing is opt-in. A release must explicitly enable the surface
    /// after the backend URL and moderation configuration have been verified.
    static var isEnabled: Bool {
        let raw = (Bundle.main.infoDictionary?["PublicSharingEnabled"] as? String ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        return ["1", "true", "yes"].contains(raw)
    }

    // MARK: - Base URL

    /// The backend sharing base URL, read from Info.plist.
    /// Returns `nil` when the key is absent or the value is not a valid URL.
    static var baseURL: URL? {
        guard
            let raw = Bundle.main.infoDictionary?["PublicSharingBaseURL"] as? String,
            !raw.isEmpty,
            let url = URL(string: raw)
        else {
            return nil
        }
        return url
    }

    // MARK: - Derived endpoint URLs

    static var publishURL: URL? {
        baseURL?.appendingPathComponent("shared-outputs")
    }

    static func unpublishURL(sharedOutputID: String) -> URL? {
        baseURL?.appendingPathComponent("shared-outputs/\(sharedOutputID)")
    }

    static var publishEpubURL: URL? {
        baseURL?.appendingPathComponent("shared-outputs/epub")
    }

    static func sharedEpubDownloadURL(sharedOutputID: String) -> URL? {
        baseURL?.appendingPathComponent("shared-outputs/\(sharedOutputID)/epub")
    }

    static var sectionEligibilityURL: URL? {
        baseURL?.appendingPathComponent("section-eligibility")
    }

    static var publicListURL: URL? {
        baseURL?.appendingPathComponent("shared-outputs")
    }

    static func publicDetailURL(sharedOutputID: String) -> URL? {
        baseURL?.appendingPathComponent("shared-outputs/\(sharedOutputID)")
    }

    /// Endpoint for recording a remix event: `POST /remix-events`.
    static var remixEventsURL: URL? {
        baseURL?.appendingPathComponent("remix-events")
    }

    /// Endpoint for submitting a report on a shared output:
    /// `POST /shared-outputs/{id}/reports`.
    static func reportURL(sharedOutputID: String) -> URL? {
        baseURL?.appendingPathComponent("shared-outputs/\(sharedOutputID)/reports")
    }
}
