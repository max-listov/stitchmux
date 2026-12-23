import AppKit
import Observation
import UserNotifications

/// Tells when a session starts waiting for a person. Off until the person turns it on: many
/// already hear about it from somewhere else.
@MainActor @Observable
final class Notifier: NSObject, UNUserNotificationCenterDelegate {
  private static let setting = "notifications"
  private(set) var isOn = UserDefaults.standard.bool(forKey: setting)
  /// macOS has its own switch for each app.
  private(set) var isBlocked = false
  @ObservationIgnored private var center: UNUserNotificationCenter?
  @ObservationIgnored private var open: (String) -> Void = { _ in }
  @ObservationIgnored private var watch = AttentionWatch()

  /// Only a real app bundle can use Notification Center.
  func start(open: @escaping (String) -> Void) {
    self.open = open
    center = .current()
    center?.delegate = self
    if isOn { ask() }
  }
  func set(_ on: Bool) {
    isOn = on
    UserDefaults.standard.set(on, forKey: Self.setting)
    if on { ask() } else { center?.removeAllDeliveredNotifications() }
  }
  private func ask() {
    guard let center else { return }
    Task {
      _ = try? await center.requestAuthorization(options: [.alert, .sound])
      isBlocked = await center.notificationSettings().authorizationStatus == .denied
    }
  }
  static func openSettings() {
    let id = Bundle.main.bundleIdentifier ?? ""
    URL(string: "x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=\(id)").map { _ = NSWorkspace.shared.open($0) }
  }

  func follow(_ fleet: FleetStore) {
    guard fleet.loaded else { return }
    let (new, over) = watch.take(fleet.attention)
    guard isOn, let center else { return }
    if !over.isEmpty { center.removeDeliveredNotifications(withIdentifiers: over) }
    for session in new {
      let content = UNMutableNotificationContent()
      content.title = "\(session.name) \(session.presence == .blocked ? "is blocked" : "needs an answer")"
      content.body = session.question ?? session.trouble ?? session.group
      content.sound = .default
      content.userInfo = ["session": session.id]
      center.add(UNNotificationRequest(identifier: session.id, content: content, trigger: nil))
    }
  }

  nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async
    -> UNNotificationPresentationOptions { [.banner, .list, .sound] }
  nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
    guard let session = response.notification.request.content.userInfo["session"] as? String else { return }
    await MainActor.run { open(session) }
  }
}

/// Who began to wait since the last look. Those who waited when the app started are not news.
struct AttentionWatch {
  private var known: Set<String>?
  mutating func take(_ waiting: [Session]) -> (new: [Session], over: [String]) {
    let ids = Set(waiting.map(\.id))
    defer { known = ids }
    guard let known else { return ([], []) }
    return (waiting.filter { !known.contains($0.id) }, known.subtracting(ids).sorted())
  }
}
