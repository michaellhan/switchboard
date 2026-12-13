#if os(iOS)
import ActivityKit
import SwiftUI
import WidgetKit

// A running task on the lock screen and in the Dynamic Island: its title, what it is doing and for how long.
// When it finishes the outcome stays up for a few minutes.

private extension ActivityViewContext<TaskActivityAttributes> {
    var title: String {
        let t = state.title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return t.isEmpty ? attributes.title : t
    }
    var started: Date { Date(timeIntervalSince1970: state.startedAt ?? attributes.startedAt) }
    /// What it is doing now, or how it ended.
    var doing: String {
        guard state.isLive else { return SBWords.status(state.status) }
        let step = state.step?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return step.isEmpty ? SBWords.doing(state.status) : step
    }
    var lamp: Color { Palette.status(state.status, live: Palette.text) }
    var link: URL { SBLink.task(attributes.taskId) }
}

/// A clock that counts up while the task works, and the time it took once it has ended.
private struct Elapsed: View {
    let context: ActivityViewContext<TaskActivityAttributes>

    var body: some View {
        if context.state.isLive {
            Text(context.started, style: .timer)
        } else if let end = context.state.updatedAt {
            Text(SBWords.took(end - context.started.timeIntervalSince1970))
        }
    }
}

struct TaskLiveActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: TaskActivityAttributes.self) { context in
            // The lock screen and the banner.
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 7) {
                    Logo(size: 14)
                    Text(context.state.isLive ? SBWords.status(context.state.status) : "Finished")
                        .font(.caption.weight(.semibold)).foregroundStyle(Palette.muted)
                    Spacer(minLength: 8)
                    Elapsed(context: context)
                        .font(.caption.monospacedDigit()).foregroundStyle(Palette.muted)
                        .multilineTextAlignment(.trailing)
                        .frame(maxWidth: 80, alignment: .trailing)
                }
                Text(context.title).font(.headline).foregroundStyle(Palette.text).lineLimit(2)
                HStack(spacing: 7) {
                    Dot(color: context.lamp, size: 8)
                    Text(context.isStale && context.state.isLive ? "Open Switchboard to see where it is" : context.doing)
                        .font(.subheadline).foregroundStyle(Palette.muted).lineLimit(1)
                }
            }
            .padding(16)
            .activityBackgroundTint(Palette.bg)
            .activitySystemActionForegroundColor(Palette.text)
            .widgetURL(context.link)
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    HStack(spacing: 6) {
                        Dot(color: context.lamp, size: 8)
                        Text(context.state.isLive ? SBWords.status(context.state.status) : "Finished").font(.caption.weight(.semibold))
                    }
                    .padding(.leading, 4)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    Elapsed(context: context)
                        .font(.caption.monospacedDigit())
                        .multilineTextAlignment(.trailing)
                        .frame(maxWidth: 64, alignment: .trailing)
                        .padding(.trailing, 4)
                }
                DynamicIslandExpandedRegion(.center) {
                    Text(context.title).font(.subheadline.weight(.semibold)).lineLimit(1)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    Text(context.doing).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 4)
                }
            } compactLeading: {
                Dot(color: context.lamp, size: 9).padding(.leading, 3)
            } compactTrailing: {
                Elapsed(context: context)
                    .font(.caption2.monospacedDigit())
                    .multilineTextAlignment(.trailing)
                    .frame(maxWidth: 44, alignment: .trailing)
            } minimal: {
                Dot(color: context.lamp, size: 9)
            }
            .widgetURL(context.link)
        }
    }
}
#endif
