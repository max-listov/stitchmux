import Foundation

/// Which conversations are side by side: columns from left to right, each a stack of panes.
/// A session is on the board once: two panes of it would write into one draft.
struct Board: Equatable, Codable, Sendable {
  enum Edge: Sendable { case left, right, above, below }
  struct Column: Equatable, Codable, Sendable {
    var panes: [String]
    /// Shares of the column's height, one for each pane.
    var heights: [Double]
    init(_ panes: [String]) { (self.panes, heights) = (panes, Board.even(panes.count)) }
  }
  private(set) var columns: [Column] = []
  /// Shares of the board's width, one for each column.
  private(set) var widths: [Double] = []
  /// The pane the toolbar, the inspector and the menus speak about.
  private(set) var focus: String?

  var panes: [String] { columns.flatMap(\.panes) }
  func contains(_ id: String) -> Bool { columns.contains { $0.panes.contains(id) } }

  /// Shows a session: where it already is, otherwise in the focused pane.
  mutating func show(_ id: String) {
    defer { focus = id }
    if contains(id) { return }
    guard let focus, let place = place(focus) else { return put([.init([id])], at: 0) }
    columns[place.column].panes[place.row] = id
  }

  /// Opens a session beside another, or moves it there.
  mutating func open(_ id: String, _ edge: Edge, of target: String) {
    guard id != target else { return }
    guard contains(target) else { return show(id) }
    if contains(id) { remove(id) }
    guard let place = place(target) else { return }
    switch edge {
    case .left: put([.init([id])], at: place.column)
    case .right: put([.init([id])], at: place.column + 1)
    case .above, .below:
      var panes = columns[place.column].panes
      panes.insert(id, at: place.row + (edge == .below ? 1 : 0))
      columns[place.column] = .init(panes)
    }
    focus = id
  }

  /// Puts a session into the place of another; the two change places when both are on the board.
  mutating func replace(_ target: String, with id: String) {
    guard id != target, let there = place(target) else { return }
    if let here = place(id) { columns[here.column].panes[here.row] = target }
    columns[there.column].panes[there.row] = id
    focus = id
  }

  /// The pane that takes its place gets the focus.
  mutating func remove(_ id: String) {
    guard let place = place(id) else { return }
    let index = panes.firstIndex(of: id) ?? 0
    var rest = columns[place.column].panes
    rest.remove(at: place.row)
    if rest.isEmpty {
      columns.remove(at: place.column)
      widths = Self.even(columns.count)
    } else { columns[place.column] = .init(rest) }
    if focus == id { focus = panes.isEmpty ? nil : panes[min(index, panes.count - 1)] }
  }

  mutating func select(_ id: String) { if contains(id) { focus = id } }
  /// The pane `step` places further, around the end.
  func next(_ step: Int) -> String? {
    guard let focus, let index = panes.firstIndex(of: focus), panes.count > 1 else { return nil }
    return panes[(index + step + panes.count) % panes.count]
  }
  mutating func resize(widths: [Double]) { if widths.count == columns.count { self.widths = widths } }
  mutating func resize(column: Int, heights: [Double]) {
    if columns.indices.contains(column), heights.count == columns[column].panes.count { columns[column].heights = heights }
  }

  private mutating func put(_ new: [Column], at index: Int) {
    columns.insert(contentsOf: new, at: index)
    widths = Self.even(columns.count)
  }
  private func place(_ id: String) -> (column: Int, row: Int)? {
    for (column, value) in columns.enumerated() { if let row = value.panes.firstIndex(of: id) { return (column, row) } }
    return nil
  }
  private static func even(_ count: Int) -> [Double] { Array(repeating: 1 / Double(max(1, count)), count: count) }

  /// What a session dropped at a point of a pane does: opens at the nearest edge, or, in the middle, takes its place.
  static func edge(at point: CGPoint, in size: CGSize) -> Edge? {
    guard size.width > 0, size.height > 0 else { return nil }
    let (x, y) = (point.x / size.width, point.y / size.height)
    let nearest = [(x, Edge.left), (1 - x, .right), (y, .above), (1 - y, .below)].min { $0.0 < $1.0 }
    return nearest.flatMap { $0.0 < 0.28 ? $0.1 : nil }
  }
}
