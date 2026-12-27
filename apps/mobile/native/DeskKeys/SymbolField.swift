import SwiftUI
import UIKit

// The searchable modifier positions the field under the keyboard in a
// One sheet. Host the system search bar at the top of the sheet instead.
public struct SymbolField: View {
  let autoFocus: Bool
  let onChange: (String) -> Void
  let onSubmit: (String) -> Void

  public var body: some View {
    SearchBar(autoFocus: autoFocus, change: onChange, submit: onSubmit)
  }
}

private struct SearchBar: UIViewRepresentable {
  let autoFocus: Bool
  let change: (String) -> Void
  let submit: (String) -> Void

  final class Bar: UISearchBar {
    var focusOnArrival = false
    override func didMoveToWindow() {
      super.didMoveToWindow()
      if window != nil && focusOnArrival {
        focusOnArrival = false
        becomeFirstResponder()
      }
    }
  }

  final class Coordinator: NSObject, UISearchBarDelegate {
    var owner: SearchBar
    init(_ owner: SearchBar) { self.owner = owner }
    func searchBar(_ searchBar: UISearchBar, textDidChange text: String) { owner.change(text) }
    func searchBarSearchButtonClicked(_ searchBar: UISearchBar) { owner.submit(searchBar.text ?? "") }
  }

  func makeCoordinator() -> Coordinator { Coordinator(self) }

  func makeUIView(context: Context) -> Bar {
    let field = Bar()
    field.delegate = context.coordinator
    field.searchBarStyle = .minimal
    field.autocapitalizationType = .allCharacters
    field.autocorrectionType = .no
    field.placeholder = "Symbol or company"
    field.searchTextField.accessibilityIdentifier = "search-input"
    field.focusOnArrival = autoFocus
    return field
  }

  func updateUIView(_ field: Bar, context: Context) { context.coordinator.owner = self }
}
