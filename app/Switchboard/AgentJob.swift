#if os(macOS)
import Foundation

/// The Mac app started by launchd with `--agent-job`, for one agent you gave access to private data (src/access.ts).
/// macOS goes by the program launchd started, for everything that program starts in turn, so an agent started here has
/// what this app has in System Settings → Privacy & Security → Full Disk Access: nothing until you switch it on there.
/// There is no window and no Dock icon: it never becomes an app.
///   --agent-job check <file>            writes yes or no to the file: can something only Full Disk Access opens be opened?
///   --agent-job run <command> <args…>   runs the command as a child (not exec, which would leave this app's name) until it ends
enum AgentJob {
    static func runIfAsked() {
        let a = Array(CommandLine.arguments.dropFirst())
        guard a.count >= 3, a[0] == "--agent-job" else { return }
        switch a[1] {
        case "check":
            let fd = open("/Library/Application Support/com.apple.TCC/TCC.db", O_RDONLY) // opened, never read
            if fd >= 0 { close(fd) }
            do { try (fd >= 0 ? "yes\n" : "no\n").write(toFile: a[2], atomically: true, encoding: .utf8) } catch { exit(1) }
            exit(0)
        case "run":
            let p = Process()
            p.executableURL = URL(fileURLWithPath: a[2])
            p.arguments = Array(a.dropFirst(3))
            do { try p.run() } catch { exit(127) }
            p.waitUntilExit()
            exit(p.terminationStatus)
        default:
            exit(2)
        }
    }
}
#endif
