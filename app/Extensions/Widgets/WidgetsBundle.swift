import SwiftUI
import WidgetKit

@main
struct SwitchboardWidgets: WidgetBundle {
    var body: some Widget {
        StatusWidget()
        #if os(iOS)
        TaskLiveActivity()
        #endif
    }
}
