import UIKit
import UIKit.UIGestureRecognizerSubclass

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
// It also tells lib/lock.ts when the app is being used, wherever the finger is:
// a sheet is not beneath the page, so the page never hears of touches there.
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

  /// A touch or typing anywhere in the app, at most once a second.
  func onUse(_ callback: @escaping () -> Void) {
    Use.shared.start(callback)
  }

  /// How long ago, in ms, the last touch began: the first finger down, in any
  /// window. A sheet tells the page that it was swiped away, never since when.
  func touchAge() -> Double {
    (ProcessInfo.processInfo.systemUptime - Use.shared.began) * 1000
  }
}

/// Notices touches in every window of the app (sheets, dialogs, popovers) and
/// typing, and takes nothing away from what is touched.
@MainActor private final class Use: NSObject {
  static let shared = Use()
  private var callback: (() -> Void)?
  private var last = Date.distantPast
  /// when the last touch began, on the clock of touch events
  fileprivate(set) var began: TimeInterval = 0

  func start(_ callback: @escaping () -> Void) {
    let first = self.callback == nil
    self.callback = callback
    guard first else { return }
    let on = { (name: Notification.Name, action: Selector) in
      NotificationCenter.default.addObserver(self, selector: action, name: name, object: nil)
    }
    on(UIWindow.didBecomeVisibleNotification, #selector(watch))
    on(UITextField.textDidChangeNotification, #selector(used))
    on(UITextView.textDidChangeNotification, #selector(used))
    watch()
  }

  @objc private func watch() {
    for w in UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).flatMap(\.windows)
    where !(w is CoverWindow) && !(w.gestureRecognizers ?? []).contains(where: { $0 is Touches }) {
      w.addGestureRecognizer(Touches(target: nil, action: nil))
    }
  }

  @objc fileprivate func used() {
    guard Date().timeIntervalSince(last) >= 1 else { return }
    last = Date()
    callback?()
  }
}

/// Sees the touches of a window and never recognizes anything.
private final class Touches: UIGestureRecognizer {
  override init(target: Any?, action: Selector?) {
    super.init(target: target, action: action)
    cancelsTouchesInView = false
    delaysTouchesBegan = false
    delaysTouchesEnded = false
  }

  override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
    // not a finger that joins one already down
    if event.touches(for: self)?.allSatisfy({ $0.phase == .began }) ?? true { Use.shared.began = event.timestamp }
    Use.shared.used()
  }
  override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) { Use.shared.used() }
  override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) { end(event) }
  override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) { end(event) }

  private func end(_ event: UIEvent) {
    Use.shared.used()
    let down = event.touches(for: self)?.contains { $0.phase != .ended && $0.phase != .cancelled } ?? false
    if !down { state = .failed }
  }

  override func canPrevent(_ other: UIGestureRecognizer) -> Bool { false }
  override func canBePrevented(by other: UIGestureRecognizer) -> Bool { false }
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
  private let mark = UIImageView(image: UIImage(named: "Splash"))
  private let state = UILabel()
  private let button = UIButton(configuration: .filled())
  private let message = UILabel()
  private var look: Look?
  private var across: NSLayoutConstraint?
  private var down: NSLayoutConstraint?

  /// Where VoiceOver goes first.
  var focus: UIView { button.isHidden ? mark : button }

  override var supportedInterfaceOrientations: UIInterfaceOrientationMask { .all }
  override var preferredStatusBarStyle: UIStatusBarStyle { look?.dark == false ? .darkContent : .lightContent }

  override func viewDidLoad() {
    super.viewDidLoad()
    view.accessibilityIdentifier = "lock-cover"
    mark.contentMode = .scaleAspectFit
    mark.isAccessibilityElement = true
    mark.accessibilityLabel = "Tasty Desk"
    state.text = "Tasty Desk is locked"
    state.accessibilityTraits = .header
    for (label, size, weight) in [(state, 22, .semibold), (message, 15, .regular)] as [(UILabel, CGFloat, UIFont.Weight)] {
      label.font = UIFontMetrics.default.scaledFont(for: .systemFont(ofSize: size, weight: weight), maximumPointSize: size * 2)
      label.adjustsFontForContentSizeCategory = true
      label.textAlignment = .center
      label.numberOfLines = 0
    }
    button.accessibilityIdentifier = "unlock"
    button.addAction(UIAction { _ in Cover.shared.onUnlock() }, for: .primaryActionTriggered)

    let stack = UIStackView(arrangedSubviews: [mark, state, button, message])
    stack.axis = .vertical
    stack.alignment = .center
    stack.spacing = 22
    stack.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(stack)
    let across = stack.centerXAnchor.constraint(equalTo: view.centerXAnchor)
    let down = stack.centerYAnchor.constraint(equalTo: view.centerYAnchor)
    self.across = across
    self.down = down
    NSLayoutConstraint.activate([
      across,
      down,
      stack.widthAnchor.constraint(lessThanOrEqualTo: view.safeAreaLayoutGuide.widthAnchor, constant: -48),
      stack.widthAnchor.constraint(lessThanOrEqualToConstant: 360),
      mark.widthAnchor.constraint(equalToConstant: 64),
      mark.heightAnchor.constraint(equalToConstant: 60),
      button.heightAnchor.constraint(greaterThanOrEqualToConstant: 50),
      button.widthAnchor.constraint(greaterThanOrEqualToConstant: 180),
    ])
  }

  /// In the middle, or beside the fold of a half-open iPhone: a button on the
  /// fold is blurred and takes no touch there. Runs again when the fold changes.
  override func viewWillLayoutSubviews() {
    super.viewWillLayoutSubviews()
    let all = view.bounds
    var side = all
    if #available(iOS 27.1, *), let fold = view.reservedRegions(kind: .division).first(where: \.isActive)?.frame {
      if fold.height > fold.width {
        side = CGRect(x: fold.maxX, y: 0, width: all.maxX - fold.maxX, height: all.height)
      } else {
        side = CGRect(x: 0, y: fold.maxY, width: all.width, height: all.maxY - fold.maxY)
      }
    }
    across?.constant = side.midX - all.midX
    down?.constant = side.midY - all.midY
  }

  /// Not locked is the plain cover shown while the app is away.
  func show(_ look: Look, locked: Bool) {
    loadViewIfNeeded()
    mark.isAccessibilityElement = !locked
    state.isHidden = !locked
    button.isHidden = !locked
    message.isHidden = !locked || look.message.isEmpty
    guard look != self.look else { return }
    let said = self.look?.message
    self.look = look
    // the colors of app/theme.css
    let color = { (dark: Int, light: Int) in UIColor(rgb: look.dark ? dark : light) }
    view.backgroundColor = color(0x0B0B0C, 0xFFFFFF)
    state.textColor = color(0xF2F2F2, 0x111111)
    message.textColor = color(0xF0444F, 0xCC2834)
    message.text = look.message
    var c = UIButton.Configuration.filled()
    let title = look.busy ? look.button : look.message.isEmpty ? "Unlock" : "Try again"
    c.attributedTitle = AttributedString(title, attributes: AttributeContainer([.font: UIFontMetrics.default.scaledFont(for: .systemFont(ofSize: 17, weight: .semibold), maximumPointSize: 34)]))
    c.image = UIImage(systemName: look.button.contains("Touch ID") ? "touchid" : "faceid")
    c.imagePadding = 8
    c.contentInsets = NSDirectionalEdgeInsets(top: 12, leading: 22, bottom: 12, trailing: 22)
    c.baseBackgroundColor = UIColor(rgb: 0xE8A93A)
    c.baseForegroundColor = UIColor(rgb: 0x120D02)
    c.cornerStyle = .capsule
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
