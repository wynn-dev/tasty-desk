import UIKit

// Whether VoiceOver or Switch Control is on. They go from one element to the
// next, and a table drawn as a canvas is a single one: the app shows text rows
// instead (app/theme.ts).

@MainActor final class Assistive: PeachModule {
  init() {}

  /// Called at once with what is on, then at every change.
  func onChange(_ callback: @escaping (Bool) -> Void) {
    Watch.shared.start(callback)
  }
}

@MainActor private final class Watch: NSObject {
  static let shared = Watch()
  private var callback: ((Bool) -> Void)?

  func start(_ callback: @escaping (Bool) -> Void) {
    if self.callback == nil {
      for name in [UIAccessibility.voiceOverStatusDidChangeNotification, UIAccessibility.switchControlStatusDidChangeNotification] {
        NotificationCenter.default.addObserver(self, selector: #selector(changed), name: name, object: nil)
      }
    }
    self.callback = callback
    changed()
  }

  @objc private func changed() {
    callback?(UIAccessibility.isVoiceOverRunning || UIAccessibility.isSwitchControlRunning)
  }
}
