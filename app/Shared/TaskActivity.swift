#if os(iOS)
import ActivityKit
import Foundation

/// A running task on the lock screen and in the Dynamic Island. The app starts and updates it while it is
/// alive; the daemon updates it by push when the app is suspended (see SBActivityState for the push's keys).
struct TaskActivityAttributes: ActivityAttributes {
    typealias ContentState = SBActivityState

    var taskId: Int
    /// The title when it started; a state's own title replaces it.
    var title: String
    /// Epoch seconds; a state's own startedAt replaces it.
    var startedAt: Double
}
#endif
