import CoreImage.CIFilterBuiltins
import SwiftUI

struct SettingsView: View {
    @EnvironmentObject var store: Store
    @State private var server = ""
    @State private var token = ""
    @State private var showPair = false

    var body: some View {
        Form {
            Section {
                TextField("http://your-mac:7788", text: $server)
                    .autocorrectionDisabled()
                    #if os(iOS)
                    .textInputAutocapitalization(.never)
                    .keyboardType(.URL)
                    #endif
                SecureField("Token", text: $token)
                Button("Save") { store.save(server: server, token: token) }
                    .disabled(URL(string: server.trimmingCharacters(in: .whitespaces))?.host == nil)
            } header: {
                Text("Server")
            } footer: {
                if store.fromThisMac {
                    Text("Using this Mac's switchboard settings (~/.switchboard/client.json).")
                } else {
                    Text("The address of the Mac that runs the switchboard daemon, and the token from its ~/.switchboard/daemon.env. Both devices need to be on the same Tailscale network.")
                }
            }
            Section {
                LabeledContent("Status", value: status)
            }
            if store.configured {
                Section {
                    Button(showPair ? "Hide the code" : "Show a pairing code") { showPair.toggle() }
                    if showPair, let link = store.pairLink, let code = Self.qr(link) {
                        code.interpolation(.none).resizable().scaledToFit().frame(maxWidth: 240)
                            .padding(10)
                            .background(.white, in: RoundedRectangle(cornerRadius: 12))
                    }
                } header: {
                    Text("Set up another device")
                } footer: {
                    Text("Point the other device's camera at the code and open the link in Switchboard. The code contains your token, so only show it to your own devices.")
                }
            }
        }
        .formStyle(.grouped)
        .navigationTitle("Settings")
        .onAppear { server = store.server; token = store.token }
        .onChange(of: store.server) { server = store.server; token = store.token }
    }

    private var status: String {
        if !store.configured { return "Not set up" }
        if let e = store.error { return e }
        return store.state == nil ? "Connecting…" : "Connected"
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
