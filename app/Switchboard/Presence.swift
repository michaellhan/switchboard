import LocalAuthentication
import CryptoKit
import SwiftUI
#if os(macOS)
import AppKit
#endif

/// The door asks for a second signature before it saves a command that runs on a device or signs a device in to another
/// account (src/features/gate.ts). On iPhone/iPad the Secure Enclave signs only after Face ID or the passcode; on Mac
/// it asks for Touch ID or your Mac password. One confirmation holds for two minutes, and ends when the app leaves
/// the screen.
@MainActor
final class Presence {
    static let shared = Presence()
    private var held: (context: LAContext, at: Date)?
    private var asking: Task<LAContext, Error>?

    func start() {
        #if os(iOS)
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
        #else
        Door.unlock = { tag, reason, again in
            _ = try await Presence.shared.confirm(reason, again: again)
            let account = String(decoding: tag, as: UTF8.self)
            guard let raw = Door.macKeychainGet(account.isEmpty ? "door.presence" : account) else {
                throw APIError(message: "Missing signing key. Make a new key in Settings with Tailscale on.")
            }
            let key = try P256.Signing.PrivateKey(rawRepresentation: raw)
            return { text in
                try key.signature(for: text).derRepresentation
            }
        }
        NotificationCenter.default.addObserver(forName: NSApplication.didResignActiveNotification, object: nil, queue: .main) { _ in
            MainActor.assumeIsolated { Presence.shared.drop() }
        }
        #endif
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
            #if os(iOS)
            // The system shows no prompt until the app is on screen.
            for _ in 0..<50 where UIApplication.shared.applicationState != .active { try? await Task.sleep(for: .milliseconds(100)) }
            let context = LAContext()
            do {
                // Asked for the key's own lock, not for a policy like it, and never answered by the device's last unlock:
                // the context can say yes to either while the Secure Enclave still refuses to sign (TKError -5).
                guard try await context.evaluateAccessControl(Door.presenceAccess(), operation: .useKeySign, localizedReason: reason) else { throw LAError(.authenticationFailed) }
            } catch {
                throw APIError(message: (error as? LAError)?.code == .passcodeNotSet ? "Set a passcode on this device first." : "Not confirmed, so nothing was sent.")
            }
            return context
            #else
            let context = LAContext()
            do {
                guard try await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) else { throw LAError(.authenticationFailed) }
            } catch {
                throw APIError(message: "Not confirmed, so nothing was sent.")
            }
            return context
            #endif
        }
        asking = ask
        defer { asking = nil }
        let context = try await ask.value
        held = (context, Date())
        return context
    }
}

// MARK: Settings

/// Whether this device needs Tailscale, in the Server card.
struct DoorRow: View {
    @EnvironmentObject var store: Store
    @State private var busy = false
    @State private var note: String?

    private var copyOn: String {
        #if os(iOS)
        "Works on any connection, with Tailscale off. Every request is signed by a key that can't leave this device, and Face ID is only asked for to save a command or sign a device in to another account."
        #else
        "Works on any connection, with Tailscale off. Every request is signed by a key in your Mac's Keychain, and Touch ID or your password is asked for sensitive actions."
        #endif
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(store.doorOpen
                ? copyOn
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

/// The devices that may reach the daemon from outside the tailnet, and a way to shut one out.
struct DoorDevices: View {
    @EnvironmentObject var store: Store
    @State private var door: DoorResp?
    @State private var asking: String?
    @State private var problem: String?

    var body: some View {
        Group {
            if let door, door.on {
                VStack(alignment: .leading, spacing: 10) {
                    SectionLabel("Devices that work without Tailscale")
                    Text(door.devices.isEmpty
                        ? "None yet. Open Switchboard on an iPhone, iPad or Mac once with Tailscale on."
                        : "Each signs its requests with a key of its own. Lost one? Remove it here, and in Tailscale's list of machines too.")
                        .font(.ui(.caption))
                        .foregroundStyle(Theme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                    ForEach(door.devices) { d in
                        HStack(alignment: .firstTextBaseline, spacing: 10) {
                            Text(d.name).font(.ui(.callout).weight(.medium)).lineLimit(1)
                            if let tag = Self.platformLabel(d.platform) {
                                Text(tag)
                                    .font(.ui(.caption2).monospaced())
                                    .foregroundStyle(Theme.muted)
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 2)
                                    .background(Theme.inset, in: Capsule())
                            }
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

    private static func platformLabel(_ p: String?) -> String? {
        switch p {
        case "ios": return "iPhone"
        case "ipados": return "iPad"
        case "macos": return "Mac"
        default: return nil
        }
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
    struct Device: Decodable, Identifiable { let id: String; let name: String; let platform: String?; let seenAt: Double? }
    let on: Bool
    let devices: [Device]
}

private struct DoorDone: Decodable { let ok: Bool }
