import SwiftUI

// A phone has no room for the composers' choices between the box and the keyboard. There they are rows in a sheet:
// the same ChipMenus and switches, which draw themselves as rows where `chipRows` is set.

extension EnvironmentValues {
    @Entry var chipRows = false
}

/// The phone composers' one button for every choice. It says what was changed from the defaults.
struct OptionsButton: View {
    let changed: [String]
    var warn = false
    let open: () -> Void

    var body: some View {
        Button(action: open) {
            HStack(spacing: 6) {
                Image(systemName: "slider.horizontal.3")
                Text(changed.isEmpty ? "Options" : changed.joined(separator: " · ")).lineLimit(1).truncationMode(.tail)
            }
            .font(.ui(.callout))
            .foregroundStyle(warn ? Theme.warn : changed.isEmpty ? Theme.muted : Theme.text)
            .padding(.horizontal, 9)
            .padding(.vertical, Theme.tap)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Options")
        .accessibilityValue(changed.joined(separator: ", "))
    }
}

struct OptionsSheet<Rows: View, Lead: View>: View {
    @Environment(\.dismiss) private var dismiss
    /// Puts every choice back on its default; nil when there is nothing to put back.
    var reset: (() -> Void)? = nil
    @ViewBuilder let rows: Rows
    @ViewBuilder let lead: Lead

    var body: some View {
        NavigationStack {
            List {
                Group {
                    rows
                    if let reset { Button("Reset to defaults", action: reset).foregroundStyle(Theme.muted) }
                }
                .listRowBackground(Theme.surface)
                .listRowSeparatorTint(Theme.ruleSoft)
            }
            .environment(\.chipRows, true)
            .scrollContentBackground(.hidden)
            .background(Theme.bg)
            .navigationTitle("Options")
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { lead }
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() }.tint(Theme.text) }
            }
        }
        .presentationDetents([.fraction(0.75), .large])
        .presentationDragIndicator(.visible)
    }
}

/// One choice's options, a full-width row each. Picking one goes back.
struct ChoiceList<Options: View>: View {
    @Environment(\.dismiss) private var dismiss
    let title: String
    @Binding var selection: String
    @ViewBuilder let options: Options

    var body: some View {
        List {
            Picker(title, selection: $selection) { options }
                .pickerStyle(.inline)
                .labelsHidden()
                .tint(Theme.text)
                .listRowBackground(Theme.surface)
                .listRowSeparatorTint(Theme.ruleSoft)
        }
        .environment(\.chipRows, true)
        .scrollContentBackground(.hidden)
        .background(Theme.bg)
        .navigationTitle(title)
        #if os(iOS)
        .navigationBarTitleDisplayMode(.inline)
        #endif
        .onChange(of: selection) { dismiss() }
    }
}

/// The line between groups of a menu's options; a list of rows has its own lines.
struct MenuDivider: View {
    @Environment(\.chipRows) private var rows
    var body: some View { if !rows { Divider() } }
}

struct SwitchRow: View {
    let title: String
    let note: String
    @Binding var on: Bool

    var body: some View {
        Toggle(isOn: $on) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title).foregroundStyle(Theme.text)
                Text(note).font(.ui(.caption)).foregroundStyle(Theme.muted)
            }
        }
        .tint(Theme.ok)
    }
}
