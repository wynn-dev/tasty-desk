import UIKit

// The lock screen, in a window of its own above every sheet, dialog, popover
// and keyboard. While it is up, every other window of the app takes no touch,
// has no keyboard and is not in the accessibility tree, whatever was open or
// opens later. Nothing beneath it is closed: it is all there after unlocking.
//
// It also covers the app when it goes to the background, before iOS takes the
// picture it shows in the app switcher, and stays until the app has decided on
// its return whether to lock (`cameBack`). Not when it merely turns inactive:
// the Face ID prompt over an order does that too.
//
// lib/lock.ts decides what is locked and when; this only draws it.

@MainActor final class LockWindow: PeachModule {
  init() {}

  /// `locked`: up, with the button. `coverAway`: up while in the background.
  func update(_ locked: Bool, _ coverAway: Bool, _ button: String, _ message: String, _ busy: Bool, _ dark: Bool) {
    let cover = Cover.shared
    cover.locked = locked
    cover.coverAway = coverAway
    cover.look = Look(button: button, message: message, busy: busy, dark: dark)
    cover.apply()
  }

  /// The app is back and has called `update` with what it decided.
  func cameBack() {
    Cover.shared.away = false
    Cover.shared.apply()
  }

  /// The unlock button.
  func onUnlock(_ callback: @escaping () -> Void) {
    Cover.shared.onUnlock = callback
  }
}

private struct Look: Equatable {
  var button = ""
  var message = ""
  var busy = false
  var dark = true
}

@MainActor private final class Cover: NSObject {
  static let shared = Cover()

  var locked = false
  var coverAway = false
  var away = false
  var look = Look()
  var onUnlock: () -> Void = {}

  /// A window beneath, and what to give back to it.
  private struct Beneath {
    weak var window: UIWindow?
    let hidden: Bool
    let touches: Bool
  }

  private var windows: [CoverWindow] = []
  private var beneath: [Beneath] = []

  private override init() {
    super.init()
    let on = { (name: Notification.Name, action: Selector) in
      NotificationCenter.default.addObserver(self, selector: action, name: name, object: nil)
    }
    on(UIScene.didEnterBackgroundNotification, #selector(leave))
    on(UIApplication.didEnterBackgroundNotification, #selector(leave))
    on(UIScene.didActivateNotification, #selector(changed))
    on(UIWindow.didBecomeVisibleNotification, #selector(changed))
    on(UIResponder.keyboardWillShowNotification, #selector(typing))
    on(UITextField.textDidBeginEditingNotification, #selector(typing))
    on(UITextView.textDidBeginEditingNotification, #selector(typing))
  }

  @objc private func leave() {
    guard coverAway || locked else { return }
    away = true
    apply()
    // laid out and drawn now: iOS takes its picture when this returns
    windows.forEach { $0.layoutIfNeeded() }
    CATransaction.flush()
  }

  /// A window or a scene came up while the cover may be up.
  @objc private func changed() {
    if !windows.isEmpty { apply() }
  }

  /// A field beneath took the keyboard (a sheet that focuses its field as it opens).
  @objc private func typing() {
    guard !windows.isEmpty else { return }
    Task { @MainActor in self.stopTyping() }
  }

  private func stopTyping() {
    guard !windows.isEmpty else { return }
    for b in beneath { b.window?.endEditing(true) }
  }

  func apply() {
    guard locked || away else { return uncover() }
    let first = windows.isEmpty
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    windows.removeAll { w in !scenes.contains { $0 === w.windowScene } }
    for scene in scenes where !windows.contains(where: { $0.windowScene === scene }) {
      let w = CoverWindow(windowScene: scene)
      windows.append(w)
      w.isHidden = false
    }
    for w in windows { w.content.show(look, locked: locked) }
    for w in scenes.flatMap(\.windows) where !(w is CoverWindow) && !beneath.contains(where: { $0.window === w }) {
      beneath.append(Beneath(window: w, hidden: w.accessibilityElementsHidden, touches: w.isUserInteractionEnabled))
      w.endEditing(true)
      w.accessibilityElementsHidden = true
      w.isUserInteractionEnabled = false
    }
    if first { UIAccessibility.post(notification: .screenChanged, argument: windows.first?.content.focus) }
  }

  private func uncover() {
    guard !windows.isEmpty else { return }
    for b in beneath {
      b.window?.accessibilityElementsHidden = b.hidden
      b.window?.isUserInteractionEnabled = b.touches
    }
    beneath = []
    for w in windows {
      w.isHidden = true
      w.windowScene = nil
    }
    windows = []
    UIAccessibility.post(notification: .screenChanged, argument: nil)
  }
}

private final class CoverWindow: UIWindow {
  let content = CoverScreen()

  override init(windowScene: UIWindowScene) {
    super.init(windowScene: windowScene)
    // above the keyboard's window (10,000,001), the highest one iOS uses
    windowLevel = UIWindow.Level(rawValue: 10_000_010)
    accessibilityViewIsModal = true
    rootViewController = content
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) { fatalError("not from a nib") }

  // The app's own window stays the key one: sheets that open meanwhile are
  // presented there, beneath, and not on the lock screen.
  override var canBecomeKey: Bool { false }
}

private final class CoverScreen: UIViewController {
  private let mark = UILabel()
  private let state = UILabel()
  private let button = UIButton(configuration: .filled())
  private let message = UILabel()
  private var look: Look?

  /// Where VoiceOver goes first.
  var focus: UIView { button.isHidden ? mark : button }

  override var supportedInterfaceOrientations: UIInterfaceOrientationMask { .all }
  override var preferredStatusBarStyle: UIStatusBarStyle { look?.dark == false ? .darkContent : .lightContent }

  override func viewDidLoad() {
    super.viewDidLoad()
    view.accessibilityIdentifier = "lock-cover"
    mark.attributedText = NSAttributedString(string: "TASTY DESK", attributes: [.kern: 2.6])
    mark.accessibilityLabel = "Tasty Desk"
    state.text = "Locked"
    for (label, size, weight) in [(mark, 11, .bold), (state, 12, .regular), (message, 13, .regular)] as [(UILabel, CGFloat, UIFont.Weight)] {
      label.font = UIFontMetrics.default.scaledFont(for: .systemFont(ofSize: size, weight: weight))
      label.adjustsFontForContentSizeCategory = true
      label.textAlignment = .center
      label.numberOfLines = 0
    }
    button.accessibilityIdentifier = "unlock"
    button.addAction(UIAction { _ in Cover.shared.onUnlock() }, for: .primaryActionTriggered)

    let stack = UIStackView(arrangedSubviews: [mark, state, button, message])
    stack.axis = .vertical
    stack.alignment = .center
    stack.spacing = 18
    stack.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(stack)
    NSLayoutConstraint.activate([
      stack.centerXAnchor.constraint(equalTo: view.centerXAnchor),
      stack.centerYAnchor.constraint(equalTo: view.centerYAnchor),
      stack.widthAnchor.constraint(lessThanOrEqualTo: view.safeAreaLayoutGuide.widthAnchor, constant: -48),
      stack.widthAnchor.constraint(lessThanOrEqualToConstant: 360),
      button.heightAnchor.constraint(greaterThanOrEqualToConstant: 48),
      button.widthAnchor.constraint(greaterThanOrEqualToConstant: 220),
    ])
  }

  /// Not locked is the plain cover shown while the app is away.
  func show(_ look: Look, locked: Bool) {
    loadViewIfNeeded()
    state.isHidden = !locked
    button.isHidden = !locked
    message.isHidden = !locked || look.message.isEmpty
    guard look != self.look else { return }
    let said = self.look?.message
    self.look = look
    // the colors of app/theme.css
    let color = { (dark: Int, light: Int) in UIColor(rgb: look.dark ? dark : light) }
    view.backgroundColor = color(0x0B0B0B, 0xF2F2F0)
    mark.textColor = color(0x8C8C8C, 0x6B6B6B)
    state.textColor = mark.textColor
    message.textColor = color(0xF0444F, 0xD02C38)
    message.text = look.message
    var c = UIButton.Configuration.filled()
    c.attributedTitle = AttributedString(look.button, attributes: AttributeContainer([.font: UIFontMetrics.default.scaledFont(for: .systemFont(ofSize: 14, weight: .semibold))]))
    c.baseBackgroundColor = color(0xE0A336, 0xB97C12)
    c.baseForegroundColor = color(0x111111, 0xFFFFFF)
    c.background.cornerRadius = 3
    button.configuration = c
    button.isEnabled = !look.busy
    setNeedsStatusBarAppearanceUpdate()
    if locked, !look.message.isEmpty, look.message != said {
      UIAccessibility.post(notification: .announcement, argument: look.message)
    }
  }
}

extension UIColor {
  fileprivate convenience init(rgb: Int) {
    self.init(red: CGFloat(rgb >> 16 & 0xFF) / 255, green: CGFloat(rgb >> 8 & 0xFF) / 255, blue: CGFloat(rgb & 0xFF) / 255, alpha: 1)
  }
}
