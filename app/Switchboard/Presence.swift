import LocalAuthentication
import CryptoKit
import SwiftUI

#if os(iOS)
/// The door asks for a second signature before it saves a command that runs on a Mac or signs a Mac in to another
/// account (src/features/gate.ts). The Secure Enclave gives it only after Face ID or the passcode. One confirmation
/// holds for two minutes, and ends when the app leaves the screen.
@MainActor
final class Presence {
    static let shared = Presence()
    private var held: (context: LAContext, at: Date)?
    private var asking: Task<LAContext, Error>?

    func start() {
        Door.unlock = { sealed, reason, again in
            let context = try await Presence.shared.confirm(reason, again: again)
            return { text in
                try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: sealed, authenticationContext: context).signature(for: text).derRepresentation
            }
        }
        NotificationCenter.default.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { _ in
            // Right away: a task could wait until the app is back, and end a confirmation that is in use by then.
            MainActor.assumeIsolated { Presence.shared.drop() }
        }
    }

    private func drop() {
        held?.context.invalidate()
        held = nil
    }

    /// `reason` reads on from the app's name on the system's prompt. `again`: the key refused what is held.
    private func confirm(_ reason: String, again: Bool) async throws -> LAContext {
        if again { drop() }
        if let held, Date().timeIntervalSince(held.at) < 120 { return held.context }
        // Two requests at once ask once.
        if let asking { return try await asking.value }
        let ask = Task { @MainActor in
            // The system shows no prompt until the app is on screen.
            for _ in 0..<50 where UIApplication.shared.applicationState != .active { try? await Task.sleep(for: .milliseconds(100)) }
            let context = LAContext()
            do {
                // Asked for the key's own lock, not for a policy like it, and never answered by the phone's last unlock:
                // the context can say yes to either while the Secure Enclave still refuses to sign (TKError -5).
                guard try await context.evaluateAccessControl(Door.presenceAccess(), operation: .useKeySign, localizedReason: reason) else { throw LAError(.authenticationFailed) }
            } catch {
                throw APIError(message: (error as? LAError)?.code == .passcodeNotSet ? "Set a passcode on this phone first." : "Not confirmed, so nothing was sent.")
            }
            return context
        }
        asking = ask
        defer { asking = nil }
        let context = try await ask.value
        held = (context, Date())
        return context
    }
}
#endif

// MARK: Settings

#if os(iOS)
/// Whether this phone needs Tailscale, in the Server card.
struct DoorRow: View {
    @EnvironmentObject var store: Store
    @State private var busy = false
    @State private var note: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(store.doorOpen
                ? "Works on any connection, with Tailscale off. Every request is signed by a key that can't leave this phone, and Face ID is only asked for to save a command that runs on your Mac or sign a Mac in to another account."
                : "Turn Tailscale on once and open this app: after that it works without it.")
                .font(.ui(.caption))
                .foregroundStyle(Theme.muted)
                .fixedSize(horizontal: false, vertical: true)
            if store.doorOpen {
                Button(busy ? "Making a key…" : "Make a new key") {
                    busy = true
                    Task { note = await store.renewDoor(); busy = false }
                }
                .buttonStyle(QuietButton())
                .disabled(busy)
            }
            if let note { Text(note).font(.ui(.caption)).foregroundStyle(Theme.muted).fixedSize(horizontal: false, vertical: true) }
        }
    }
}
#else
/// The phones that may reach the daemon from outside the tailnet, and a way to shut one out.
struct DoorDevices: View {
    @EnvironmentObject var store: Store
    @State private var door: DoorResp?
    @State private var asking: String?
    @State private var problem: String?

    var body: some View {
        Group {
            if let door, door.on {
                VStack(alignment: .leading, spacing: 10) {
                    SectionLabel("Phones that work without Tailscale")
                    Text(door.devices.isEmpty
                        ? "None yet. Open Switchboard on the iPhone once with Tailscale on."
                        : "Each signs its requests with a key of its own. Lost one? Remove it here, and in Tailscale's list of machines too.")
                        .font(.ui(.caption))
                        .foregroundStyle(Theme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                    ForEach(door.devices) { d in
                        HStack(alignment: .firstTextBaseline, spacing: 10) {
                            Text(d.name).font(.ui(.callout).weight(.medium)).lineLimit(1)
                            Text(Self.seen(d)).font(.ui(.callout)).foregroundStyle(Theme.muted).lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
                            if asking == d.id {
                                Button("Keep") { asking = nil }.buttonStyle(QuietButton())
                                Button("Remove it") { remove(d) }.buttonStyle(InkButton())
                            } else {
                                Button("Remove") { asking = d.id }.buttonStyle(QuietButton())
                            }
                        }
                    }
                    if let problem { Text(problem).font(.ui(.caption)).foregroundStyle(Theme.bad) }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .card()
            }
        }
        .task(id: store.server) { await load() }
    }

    private static func seen(_ d: DoorResp.Device) -> String {
        guard let at = d.seenAt else { return "not used yet" }
        if Date().timeIntervalSince1970 - at < 120 { return "used just now" }
        return "used " + RelativeDateTimeFormatter().localizedString(for: Date(timeIntervalSince1970: at), relativeTo: Date())
    }

    private func load() async { door = store.configured ? try? await store.request("/api/gate") : nil }

    private func remove(_ d: DoorResp.Device) {
        asking = nil
        Task {
            do { let _: DoorDone = try await store.request("/api/gate/devices/\(d.id)/remove", method: "POST", body: [:]); problem = nil } catch { problem = error.localizedDescription }
            await load()
        }
    }
}

struct DoorResp: Decodable {
    struct Device: Decodable, Identifiable { let id: String; let name: String; let seenAt: Double? }
    let on: Bool
    let devices: [Device]
}

private struct DoorDone: Decodable { let ok: Bool }
#endif
