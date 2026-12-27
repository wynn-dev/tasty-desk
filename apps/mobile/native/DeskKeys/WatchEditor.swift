import SwiftUI

struct WatchEntry: Codable, Equatable {
  let symbol: String
  let label: String
  let name: String
  let detail: String
  let spread: String
  let last: Double?
  let base: Double?
  let price: String
  let points: String
  let percent: String
  let fresh: Bool
  let loading: Bool
  let line: [Double]
}

private struct QuoteRow: View, Equatable {
  let row: WatchEntry
  let selected: Bool
  let scale: Double
  let dark: Bool
  @State private var flash: Color?

  nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
    lhs.row == rhs.row && lhs.selected == rhs.selected && lhs.scale == rhs.scale && lhs.dark == rhs.dark
  }

  private var muted: Color { dark ? Color(white: 0.62) : Color(white: 0.40) }
  private var up: Color { dark ? Color(red: 0.15, green: 0.71, blue: 0.49) : Color(red: 0.06, green: 0.5, blue: 0.33) }
  private var down: Color { dark ? Color(red: 0.94, green: 0.27, blue: 0.31) : Color(red: 0.8, green: 0.16, blue: 0.2) }
  private var direction: Color {
    guard row.fresh else { return muted }
    if row.points.hasPrefix("-") || row.percent.hasPrefix("-") { return down }
    if row.points.hasPrefix("+") || row.percent.hasPrefix("+") { return up }
    return muted
  }

  // Every slot depends only on the pane and text size. Even the first tick
  // cannot move another column, wrap a row or change the scroll offset.
  var body: some View {
    GeometryReader { geo in
      let width = geo.size.width
      let large = scale > 1.4
      let wide = width >= 320 * scale
      let right = min(width * 0.54, (wide ? 124 : 88) * scale)
      let spark = min(92, width - right - 94 * scale)
      HStack(spacing: 0) {
        VStack(alignment: .leading, spacing: 2) {
          Text(row.name).font(.system(size: 17 * scale, weight: .semibold))
          if !row.detail.isEmpty {
            Text(row.detail).font(.system(size: 13 * scale)).foregroundStyle(muted)
          } else if large {
            sparkline.frame(width: min(112, width - right - 6), height: 15 * scale)
          } else if wide {
            Text(row.spread).font(.system(size: 13 * scale)).foregroundStyle(muted)
          }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        if !large && spark >= 44 {
          sparkline.frame(width: spark, height: 30)
        }
        VStack(alignment: .trailing, spacing: 2) {
          if row.loading {
            placeholder.frame(width: 60 * scale, height: 13 * scale)
            placeholder.frame(width: 48 * scale, height: 10 * scale)
          } else {
            Text(row.price).font(.system(size: 17 * scale, weight: .medium))
              .foregroundStyle(row.fresh ? flash ?? .primary : muted)
              .onChange(of: row.last) { before, after in
                guard row.fresh, let before, let after else { return }
                flash = after > before ? up : down
                withAnimation(.easeOut(duration: 0.4)) { flash = nil }
              }
            Text(wide && !large ? "\(row.points)  \(row.percent)" : row.percent)
              .font(.system(size: 13 * scale, weight: .medium)).foregroundStyle(direction)
          }
        }
        .frame(width: right, alignment: .trailing)
      }
      .lineLimit(1).minimumScaleFactor(0.65).monospacedDigit()
      .frame(width: width, height: geo.size.height)
    }
    .padding(.horizontal, 12)
    .frame(height: max(48, 53 * scale))
    .background(selected ? Color(red: 0.91, green: 0.66, blue: 0.23).opacity(0.13) : Color.clear,
                in: RoundedRectangle(cornerRadius: 20))
    .contentShape(Rectangle())
  }

  private var placeholder: some View { Capsule().fill(.primary.opacity(0.08)) }

  @ViewBuilder private var sparkline: some View {
    if row.line.count < 2 {
      if row.loading { placeholder.frame(height: 8) } else { Text("–").foregroundStyle(muted) }
    } else {
      Canvas { context, size in
        let lo = min(row.line.min()!, row.base ?? .infinity)
        let hi = max(row.line.max()!, row.base ?? -.infinity)
        func y(_ p: Double) -> Double { hi == lo ? size.height / 2 : 1 + (size.height - 2) * (hi - p) / (hi - lo) }
        if let base = row.base {
          var dotted = Path()
          dotted.move(to: CGPoint(x: 0, y: y(base)))
          dotted.addLine(to: CGPoint(x: size.width, y: y(base)))
          context.stroke(dotted, with: .color(muted.opacity(0.5)), style: StrokeStyle(lineWidth: 0.7, dash: [1, 3]))
        }
        var path = Path()
        for (i, p) in row.line.enumerated() {
          let point = CGPoint(x: Double(i) * size.width / Double(row.line.count - 1), y: y(p))
          if i == 0 { path.move(to: point) } else { path.addLine(to: point) }
        }
        context.stroke(path, with: .color(direction), style: StrokeStyle(lineWidth: 1.35, lineJoin: .round))
      }
    }
  }
}

// One's iOS.List has no editMode or onMove. Keep one SwiftUI List for
// browsing and editing so selection, scrolling and handles share row IDs.
public struct WatchEditor: View {
  let rows: [WatchEntry]
  let selected: String
  let dark: Bool
  let scale: Double
  let editing: Bool
  let writable: Bool
  let first: String
  let onScroll: (String) -> Void
  let onSelect: (String) -> Void
  let onShown: (String) -> Void
  let onReorder: (String, String, Bool) -> Void
  let onRemove: (String) -> Void

  private func move(_ source: Int, to target: Int) {
    guard source != target, rows.indices.contains(source), rows.indices.contains(target) else { return }
    onReorder(rows[source].symbol, rows[target].symbol, target > source)
  }

  public var body: some View {
    ScrollViewReader { reader in
      list.onAppear {
        if !first.isEmpty { reader.scrollTo(first, anchor: .top) }
      }
    }
  }

  private var list: some View {
    List {
      ForEach(Array(rows.enumerated()), id: \.element.symbol) { index, row in
        Button { if !editing { onSelect(row.symbol) } } label: {
          QuoteRow(row: row, selected: row.symbol == selected, scale: scale, dark: dark).equatable()
        }
        .buttonStyle(.plain)
        .onAppear { onShown(row.symbol) }
        .accessibilityLabel(row.label)
        .accessibilityValue("\(index + 1) of \(rows.count), \(row.price), \(row.points), \(row.percent), \(row.spread)")
        .accessibilityIdentifier("watch-row-\(row.symbol)")
        .accessibilityActions {
          if editing && index > 0 {
            Button("Move up") { move(index, to: index - 1) }
          }
          if editing && index + 1 < rows.count {
            Button("Move down") { move(index, to: index + 1) }
          }
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
          if writable && !editing {
            Button("Remove", systemImage: "trash", role: .destructive) { onRemove(row.symbol) }
          }
        }
        .listRowBackground(Color.clear)
        .listRowInsets(EdgeInsets(top: 0, leading: 6, bottom: 0, trailing: 6))
        .listRowSeparator(.hidden)
      }
      .onMove(perform: editing ? { indices, destination in
        guard let source = indices.first else { return }
        move(source, to: destination > source ? destination - 1 : destination)
      } : nil)
      .onDelete(perform: editing && writable ? { indices in
        for index in indices { onRemove(rows[index].symbol) }
      } : nil)
    }
    .onScrollPhaseChange { _, phase, context in
      // Only a settled list updates the bookmark. No bridge calls per frame.
      guard phase == .idle else { return }
      let top = max(0, context.geometry.contentOffset.y + context.geometry.contentInsets.top)
      let index = Int(top / max(48, 53 * scale))
      if rows.indices.contains(index) { onScroll(rows[index].symbol) }
    }
    .listStyle(.plain)
    .ignoresSafeArea(.container, edges: .horizontal)
    .scrollContentBackground(.hidden)
    .environment(\.editMode, .constant(editing ? .active : .inactive))
    .environment(\.colorScheme, dark ? .dark : .light)
  }
}
