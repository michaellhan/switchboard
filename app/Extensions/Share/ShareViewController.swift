import SwiftUI

// The share extension's entry point: the system makes this controller (Info.plist names it) and hands it what
// was shared. Everything it shows is ShareView.

#if os(iOS)
import UIKit

@objc(ShareViewController)
final class ShareViewController: UIViewController {
    override func viewDidLoad() {
        super.viewDidLoad()
        let model = ShareModel(items: extensionContext?.inputItems as? [NSExtensionItem] ?? [])
        let host = UIHostingController(rootView: ShareView(model: model) { [weak self] sent in self?.finish(sent) })
        addChild(host)
        host.view.frame = view.bounds
        host.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.addSubview(host.view)
        host.didMove(toParent: self)
    }

    private func finish(_ sent: Bool) {
        if sent {
            extensionContext?.completeRequest(returningItems: nil)
        } else {
            extensionContext?.cancelRequest(withError: CocoaError(.userCancelled))
        }
    }
}
#else
import AppKit

@objc(ShareViewController)
final class ShareViewController: NSViewController {
    override func loadView() {
        let model = ShareModel(items: extensionContext?.inputItems as? [NSExtensionItem] ?? [])
        let host = NSHostingView(rootView: ShareView(model: model) { [weak self] sent in self?.finish(sent) })
        host.frame = NSRect(x: 0, y: 0, width: 460, height: 340)
        view = host
        preferredContentSize = host.frame.size
    }

    private func finish(_ sent: Bool) {
        if sent {
            extensionContext?.completeRequest(returningItems: nil)
        } else {
            extensionContext?.cancelRequest(withError: CocoaError(.userCancelled))
        }
    }
}
#endif
