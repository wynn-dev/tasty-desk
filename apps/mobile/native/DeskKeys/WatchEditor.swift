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
}

struct WatchHistory: Codable, Equatable {
  let start: Int
  let line: [Double]
  let gaps: [Int]
}

// A vertical start fails before List decides whether to scroll. Only the
// graph owns horizontal starts, leaving the rest of the row to swipe actions.
private struct SparkDrag: UIGestureRecognizerRepresentable {
  let width: CGFloat
  let enabled: Bool
  let set: (Double?) -> Void

  final class Direction: NSObject, UIGestureRecognizerDelegate {
    func gestureRecognizerShouldBegin(_ recognizer: UIGestureRecognizer) -> Bool {
      guard let pan = recognizer as? UIPanGestureRecognizer else { return false }
      let v = pan.velocity(in: pan.view)
      return abs(v.x) > 1.3 * abs(v.y)
    }

    func gestureRecognizer(_ recognizer: UIGestureRecognizer, shouldBeRequiredToFailBy other: UIGestureRecognizer) -> Bool {
      other is UIPanGestureRecognizer && !(other is UIScreenEdgePanGestureRecognizer)
    }
  }

  func makeCoordinator(converter: CoordinateSpaceConverter) -> Direction { Direction() }
  func makeUIGestureRecognizer(context: Context) -> UIPanGestureRecognizer {
    let pan = UIPanGestureRecognizer()
    pan.isEnabled = enabled
    pan.maximumNumberOfTouches = 1
    pan.delegate = context.coordinator
    return pan
  }
  func updateUIGestureRecognizer(_ pan: UIPanGestureRecognizer, context: Context) {
    pan.isEnabled = enabled
  }
  func handleUIGestureRecognizerAction(_ pan: UIPanGestureRecognizer, context: Context) {
    switch pan.state {
    case .began, .changed: set(max(0, min(1, context.converter.localLocation.x / width)))
    default: set(nil)
    }
  }
}

// A flash invalidates only this label. The sparkline has its own render pass.
private struct LastPrice: View {
  let text: String
  let last: Double?
  let normal: Color
  let up: Color
  let down: Color
  @State private var flash: Color?

  var body: some View {
    Text(text)
      .foregroundStyle(last == nil ? normal : flash ?? normal)
      .onChange(of: last) { before, after in
        guard let before, let after else { return }
        flash = after > before ? up : down
        withAnimation(.easeOut(duration: 0.4)) { flash = nil }
      }
  }
}

private struct QuoteRow: View, Equatable {
  let minute: Int?
  let editing: Bool
  let scrub: (Int?) -> Void
  let row: WatchEntry
  let history: WatchHistory
  let selected: Bool
  let scale: Double
  let dark: Bool

  nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
    lhs.minute == rhs.minute && lhs.editing == rhs.editing && lhs.row == rhs.row && lhs.history == rhs.history && lhs.selected == rhs.selected && lhs.scale == rhs.scale && lhs.dark == rhs.dark
  }

  private var muted: Color { dark ? Color(white: 0.62) : Color(white: 0.40) }
  private var up: Color { dark ? Color(red: 0.15, green: 0.71, blue: 0.49) : Color(red: 0.06, green: 0.5, blue: 0.33) }
  private var down: Color { dark ? Color(red: 0.94, green: 0.27, blue: 0.31) : Color(red: 0.8, green: 0.16, blue: 0.2) }
  private var value: (price: String, points: String, percent: String) {
    guard let minute else { return (row.price, row.points, row.percent) }
    let i = minute - history.start
    guard history.line.indices.contains(i), !history.gaps.contains(i) else { return ("–", "–", "–") }
    let p = history.line[i]
    let price = String(format: abs(p) < 1 && p != 0 ? "%.4f" : "%.2f", p)
    guard let base = row.base, base > 0 else { return (price, "–", "–") }
    func signed(_ n: Double) -> String { abs(n) < 0.005 ? "0.00" : String(format: "%+.2f", n) }
    return (price, signed(p - base), signed((p - base) * 100 / base) + "%")
  }

  private var direction: Color {
    guard row.fresh else { return muted }
    if value.points.hasPrefix("-") || value.percent.hasPrefix("-") { return down }
    if value.points.hasPrefix("+") || value.percent.hasPrefix("+") { return up }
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
            sparkline(width: max(0, min(112, width - right - 6)), height: 15 * scale)
          } else if wide {
            Text(minute == nil ? row.spread : " ").font(.system(size: 13 * scale)).foregroundStyle(muted)
          }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        if !large && spark >= 44 {
          sparkline(width: spark, height: 44)
        }
        VStack(alignment: .trailing, spacing: 2) {
          if row.loading && minute == nil {
            placeholder.frame(width: 60 * scale, height: 13 * scale)
            placeholder.frame(width: 48 * scale, height: 10 * scale)
          } else {
            LastPrice(text: value.price, last: minute == nil && row.fresh ? row.last : nil,
                      normal: row.fresh ? .primary : muted, up: up, down: down)
              .font(.system(size: 17 * scale, weight: .medium))
            Text(wide && !large ? "\(value.points)  \(value.percent)" : value.percent)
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

  private func sparkline(width: Double, height: Double) -> some View {
    graph.frame(width: width, height: min(30, height))
      .frame(height: height).contentShape(Rectangle())
      .gesture(SparkDrag(width: width, enabled: !editing && width >= 44 && history.line.count > 1) { fraction in
        scrub(fraction.map { history.start + Int(($0 * Double(history.line.count - 1)).rounded()) })
      })
  }

  @ViewBuilder private var graph: some View {
    if history.line.count < 2 {
      if row.loading && minute == nil { placeholder.frame(height: 8) } else { Text("–").foregroundStyle(muted) }
    } else {
      Canvas(rendersAsynchronously: true) { context, size in
        let samples = history.line.indices.filter { !history.gaps.contains($0) }
        guard !samples.isEmpty else { return }
        var values = history.line
        if let last = row.last, row.fresh { values[values.count - 1] = last }
        let prices = samples.map { values[$0] }
        let lo = min(prices.min()!, row.base ?? .infinity)
        let hi = max(prices.max()!, row.base ?? -.infinity)
        func y(_ p: Double) -> Double { hi == lo ? size.height / 2 : 1 + (size.height - 2) * (hi - p) / (hi - lo) }
        if let base = row.base {
          var dotted = Path()
          dotted.move(to: CGPoint(x: 0, y: y(base)))
          dotted.addLine(to: CGPoint(x: size.width, y: y(base)))
          context.stroke(dotted, with: .color(muted.opacity(0.5)), style: StrokeStyle(lineWidth: 0.7, dash: [1, 3]))
        }
        var path = Path()
        for i in samples {
          let p = values[i]
          let point = CGPoint(x: Double(i) * size.width / Double(history.line.count - 1), y: y(p))
          if i == samples.first { path.move(to: point) } else { path.addLine(to: point) }
        }
        context.stroke(path, with: .color(direction), style: StrokeStyle(lineWidth: 1.35, lineJoin: .round))
        if let minute, history.line.indices.contains(minute - history.start) {
          let x = Double(minute - history.start) * size.width / Double(history.line.count - 1)
          var cursor = Path()
          cursor.move(to: CGPoint(x: x, y: 0))
          cursor.addLine(to: CGPoint(x: x, y: size.height))
          context.stroke(cursor, with: .color(.accentColor), lineWidth: 1.25)
        }
      }
    }
  }
}

// A price update only invalidates the mounted rows. The list itself
// changes when its symbols, layout, selection or history change.
@Observable private final class WatchFeed {
  var entries: [String: WatchEntry] = [:]
}

private struct LiveRow: View {
  let feed: WatchFeed
  let initial: WatchEntry
  let history: WatchHistory
  let minute: Int?
  let editing: Bool
  let selected: Bool
  let scale: Double
  let dark: Bool
  let position: String
  let scrub: (Int?) -> Void
  let select: () -> Void

  var body: some View {
    let row = feed.entries[initial.symbol] ?? initial
    Button(action: select) {
      QuoteRow(minute: minute, editing: editing, scrub: scrub, row: row, history: history, selected: selected, scale: scale, dark: dark).equatable()
    }
    .buttonStyle(.plain)
    .accessibilityLabel(row.label)
    .accessibilityValue("\(position), \(row.price), \(row.points), \(row.percent), \(row.spread)")
    .accessibilityIdentifier("watch-row-\(row.symbol)")
  }
}

// One's iOS.List has no editMode or onMove. Keep one SwiftUI List for
// browsing and editing so selection, scrolling and handles share row IDs.
public struct WatchEditor: View {
  let rows: [WatchEntry]
  let histories: [WatchHistory]
  let bottom: Double
  let selected: String
  let dark: Bool
  let scale: Double
  let editing: Bool
  let writable: Bool
  let onStep: () -> Void
  let first: String
  let onScroll: (String) -> Void
  let onSelect: (String) -> Void
  let onReorder: (String, String, Bool) -> Void
  let onRemove: (String) -> Void

  @State private var feed = WatchFeed()

  public var body: some View {
    NativeList(editor: self, feed: feed)
      .equatable()
      .onChange(of: rows, initial: true) { _, entries in
        feed.entries = Dictionary(entries.map { ($0.symbol, $0) }, uniquingKeysWith: { _, latest in latest })
      }
  }
}

private struct NativeList: View, Equatable {
  let editor: WatchEditor
  let feed: WatchFeed
  @State private var minute: Int?
  @State private var lastStep = 0.0

  nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
    let a = lhs.editor, b = rhs.editor
    return lhs.feed === rhs.feed && a.selected == b.selected && a.dark == b.dark && a.scale == b.scale && a.bottom == b.bottom
      && a.editing == b.editing && a.writable == b.writable && a.histories == b.histories
      && a.rows.elementsEqual(b.rows) { $0.symbol == $1.symbol }
  }

  private func scrub(_ next: Int?) {
    guard next != minute else { return }
    minute = next
    let now = ProcessInfo.processInfo.systemUptime
    if next != nil, now - lastStep >= 0.04 {
      lastStep = now
      editor.onStep()
    }
  }

  private func move(_ source: Int, to target: Int) {
    guard source != target, editor.rows.indices.contains(source), editor.rows.indices.contains(target) else { return }
    editor.onReorder(editor.rows[source].symbol, editor.rows[target].symbol, target > source)
  }

  public var body: some View {
    ScrollViewReader { reader in
      list.onAppear {
        if !editor.first.isEmpty { reader.scrollTo(editor.first, anchor: .top) }
      }
    }
  }

  private var list: some View {
    List {
      ForEach(Array(editor.rows.enumerated()), id: \.element.symbol) { index, row in
        LiveRow(feed: feed, initial: row, history: editor.histories[index], minute: minute, editing: editor.editing,
                selected: row.symbol == editor.selected, scale: editor.scale, dark: editor.dark,
                position: "\(index + 1) of \(editor.rows.count)", scrub: scrub) {
          if !editor.editing { editor.onSelect(row.symbol) }
        }
        .accessibilityActions {
          if editor.editing && index > 0 {
            Button("Move up") { move(index, to: index - 1) }
          }
          if editor.editing && index + 1 < editor.rows.count {
            Button("Move down") { move(index, to: index + 1) }
          }
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
          if editor.writable && !editor.editing {
            Button("Remove", systemImage: "trash", role: .destructive) { editor.onRemove(row.symbol) }
          }
        }
        .listRowBackground(Color.clear)
        .listRowInsets(EdgeInsets(top: 0, leading: 6, bottom: 0, trailing: 6))
        .listRowSeparator(.hidden)
      }
      .onMove(perform: editor.editing ? { indices, destination in
        guard let source = indices.first else { return }
        move(source, to: destination > source ? destination - 1 : destination)
      } : nil)
      .onDelete(perform: editor.editing && editor.writable ? { indices in
        for index in indices { editor.onRemove(editor.rows[index].symbol) }
      } : nil)
    }
    .onScrollPhaseChange { _, phase, context in
      // Only a settled list updates the bookmark. No bridge calls per frame.
      guard phase == .idle else { return }
      let top = max(0, context.geometry.contentOffset.y + context.geometry.contentInsets.top)
      let index = Int(top / max(48, 53 * editor.scale))
      if editor.rows.indices.contains(index) { editor.onScroll(editor.rows[index].symbol) }
    }
    .overlay(alignment: .top) {
      if let minute {
        Text(Date(timeIntervalSince1970: Double(minute) * 60), format: .dateTime.hour().minute())
          .font(.system(size: 15, weight: .semibold)).monospacedDigit()
          .padding(.horizontal, 10).padding(.vertical, 4)
          .foregroundStyle(.black).background(Color(red: 0.91, green: 0.66, blue: 0.23), in: Capsule())
          .allowsHitTesting(false)
      }
    }
    .onDisappear { minute = nil }
    .listStyle(.plain)
    .contentMargins(.bottom, editor.bottom, for: .scrollContent)
    .contentMargins(.bottom, editor.bottom, for: .scrollIndicators)
    .ignoresSafeArea(.container, edges: .horizontal)
    .scrollContentBackground(.hidden)
    .environment(\.editMode, .constant(editor.editing ? .active : .inactive))
    .environment(\.colorScheme, editor.dark ? .dark : .light)
  }
}
