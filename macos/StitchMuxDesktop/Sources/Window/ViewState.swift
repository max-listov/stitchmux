import SwiftUI

/// `@State` under a name of its own. In the SDK of macOS 27 `@State` is a macro, and only Xcode brings the
/// plug-in for it: with the Command Line Tools alone, which is how the app is compiled on most Macs, a
/// source that says `@State` does not compile.
typealias ViewState = SwiftUI.State
