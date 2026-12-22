import SwiftUI

struct WatchEntry: Codable {
  let symbol: String
  let price: String
  let change: String
  let fresh: Bool
}

public struct WatchEditor: View {
  let rows: [WatchEntry]
  let selected: String
  let dark: Bool
  let onReorder: (String, String, Bool) -> Void
  let onRemove: (String) -> Void

  private func move(_ source: Int, to target: Int) {
    guard source != target, rows.indices.contains(source), rows.indices.contains(target) else { return }
    onReorder(rows[source].symbol, rows[target].symbol, target > source)
  }

  public var body: some View {
    List {
      ForEach(Array(rows.enumerated()), id: \.element.symbol) { index, row in
        HStack(spacing: 6) {
          Text(row.symbol).font(.system(size: 14, weight: .semibold))
            .foregroundStyle(row.symbol == selected ? Color(red: 0.88, green: 0.64, blue: 0.21) : Color.primary)
          Spacer(minLength: 0)
          VStack(alignment: .trailing, spacing: 2) {
            Text(row.price).font(.system(size: 13, weight: .semibold))
            Text(row.change).font(.system(size: 11)).foregroundStyle(.secondary)
          }
          .monospacedDigit()
          .opacity(row.fresh ? 1 : 0.55)
        }
        .lineLimit(1)
        .listRowBackground(Color.clear)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(row.symbol)
        .accessibilityValue("\(index + 1) of \(rows.count), \(row.price), \(row.change)")
        .accessibilityActions {
          if index > 0 { Button("Move up") { move(index, to: index - 1) } }
          if index + 1 < rows.count { Button("Move down") { move(index, to: index + 1) } }
        }
      }
      .onMove { indices, destination in
        guard let source = indices.first else { return }
        move(source, to: destination > source ? destination - 1 : destination)
      }
      .onDelete { indices in
        for index in indices { onRemove(rows[index].symbol) }
      }
    }
    .listStyle(.plain)
    .ignoresSafeArea(.container, edges: .horizontal)
    .contentMargins(.trailing, 12, for: .scrollContent)
    .scrollContentBackground(.hidden)
    .environment(\.editMode, .constant(.active))
    .environment(\.colorScheme, dark ? .dark : .light)
  }
}
