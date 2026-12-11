import CoreImage.CIFilterBuiltins
import SwiftUI

struct SettingsView: View {
    @EnvironmentObject var store: Store
    @State private var server = ""
    @State private var token = ""
    @State private var showPair = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                Text("Settings").font(.title2.weight(.semibold))

                VStack(alignment: .leading, spacing: 10) {
                    SectionLabel("Server")
                    TextField("http://your-mac:7788", text: $server)
                        .autocorrectionDisabled()
                        #if os(iOS)
                        .textInputAutocapitalization(.never)
                        .keyboardType(.URL)
                        #endif
                        .field()
                    SecureField("Token", text: $token).field()
                    HStack(spacing: 12) {
                        Button("Save") { store.save(server: server, token: token) }
                            .buttonStyle(InkButton())
                            .disabled(URL(string: server.trimmingCharacters(in: .whitespaces))?.host == nil)
                        Lamp(color: statusColor, live: store.configured && store.state == nil && store.error == nil)
                        Text(status).font(.callout).foregroundStyle(Theme.muted).lineLimit(2)
                    }
                    Text(store.fromThisMac
                        ? "Using this Mac's switchboard settings (~/.switchboard/client.json)."
                        : "The address of the Mac that runs the switchboard daemon, and the token from its ~/.switchboard/daemon.env. Both devices need to be on the same Tailscale network.")
                        .font(.caption)
                        .foregroundStyle(Theme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .card()

                if store.configured {
                    VStack(alignment: .leading, spacing: 10) {
                        SectionLabel("Set up another device")
                        Text("Point the other device's camera at the code and open the link in Switchboard. The code contains your token, so only show it to your own devices.")
                            .font(.caption)
                            .foregroundStyle(Theme.muted)
                            .fixedSize(horizontal: false, vertical: true)
                        Button(showPair ? "Hide the code" : "Show a pairing code") { showPair.toggle() }
                            .buttonStyle(QuietButton())
                        if showPair, let link = store.pairLink, let code = Self.qr(link) {
                            code.interpolation(.none).resizable().scaledToFit().frame(maxWidth: 220)
                                .padding(10)
                                .background(.white, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .card()
                }
            }
            .frame(maxWidth: 560, alignment: .leading)
            .padding(24)
            .frame(maxWidth: .infinity)
        }
        .background(Theme.bg)
        .navigationTitle("Settings")
        #if os(iOS)
        .navigationBarTitleDisplayMode(.inline)
        #endif
        .onAppear { server = store.server; token = store.token }
        .onChange(of: store.server) { server = store.server; token = store.token }
    }

    private var status: String {
        if !store.configured { return "Not set up" }
        if let e = store.error { return e }
        return store.state == nil ? "Connecting…" : "Connected"
    }

    private var statusColor: Color {
        if !store.configured { return Theme.faint }
        if store.error != nil { return Theme.bad }
        return store.state == nil ? Theme.warn : Theme.ok
    }

    static func qr(_ text: String) -> Image? {
        let f = CIFilter.qrCodeGenerator()
        f.message = Data(text.utf8)
        f.correctionLevel = "M"
        guard let out = f.outputImage?.transformed(by: CGAffineTransform(scaleX: 8, y: 8)),
              let cg = CIContext().createCGImage(out, from: out.extent)
        else { return nil }
        return Image(decorative: cg, scale: 1)
    }
}

private extension View {
    func field() -> some View {
        self.textFieldStyle(.plain)
            .padding(.horizontal, 10)
            .padding(.vertical, 9)
            .background(Theme.inset, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).stroke(Theme.rule))
    }
}
