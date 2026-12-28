import UIKit

// The system's search tab starts typing whenever it is selected, also on the way
// back to results that are there to be read. UIKit asks nobody first and has done
// it before the app hears that the tab is up, so it is declined here: at once,
// before the keyboard shows. Anybody can still tap the field.

@MainActor final class SearchRest: PeachModule {
  init() {}

  /// From leaving Search with results on it until it is up again.
  func update(_ resting: Bool) {
    Rest.shared.on = resting
  }
}

@MainActor private final class Rest: NSObject {
  static let shared = Rest()
  var on = false

  override init() {
    super.init()
    NotificationCenter.default.addObserver(self, selector: #selector(began), name: UITextField.textDidBeginEditingNotification, object: nil)
  }

  @objc private func began(_ note: Notification) {
    guard on, let field = note.object as? UITextField, let root = field.window?.rootViewController, isTabs(field, beneath: root) else { return }
    field.resignFirstResponder()
  }

  /// The search field of a tab's navigation bar; a sheet's search is none.
  private func isTabs(_ field: UITextField, beneath controller: UIViewController) -> Bool {
    if let bar = controller.navigationItem.searchController?.searchBar, bar.searchTextField === field { return true }
    return controller.children.contains { isTabs(field, beneath: $0) }
  }
}
