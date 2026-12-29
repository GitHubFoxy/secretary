import AppKit
import ApplicationServices

private func attribute(_ element: AXUIElement, _ key: String) -> AnyObject? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, key as CFString, &value) == .success else { return nil }
    return value
}

private func front() -> pid_t? {
    guard let app = NSWorkspace.shared.frontmostApplication, app.isActive,
          app.bundleURL?.lastPathComponent == "Helium.app",
          app.executableURL?.lastPathComponent == "Helium" else { return nil }
    return app.processIdentifier
}

private func focused(_ browser: AXUIElement) -> AXUIElement? {
    guard let window = attribute(browser, "AXFocusedWindow"),
          CFGetTypeID(window) == AXUIElementGetTypeID(),
          attribute(window as! AXUIElement, "AXMinimized") as? Bool == false else { return nil }
    return (window as! AXUIElement)
}

// A second top-level page or seek control makes the selection ambiguous.
// Never descend into embedded documents or another window.
private func unique(_ root: AXUIElement, page: Bool) -> AXUIElement? {
    var stack = [root]
    var found: AXUIElement?
    var budget = 4096
    while let item = stack.popLast() {
        budget -= 1
        guard budget >= 0, let role = attribute(item, "AXRole") as? String else { return nil }
        if !CFEqual(root, item) {
            if role == "AXWindow" { continue }
            if role == "AXWebArea" {
                if page {
                    guard found == nil else { return nil }
                    found = item
                }
                continue
            }
            if !page && role == "AXSlider" && isSeek(item) {
                guard found == nil else { return nil }
                found = item
                continue
            }
        }
        let children = (attribute(item, "AXChildren") as? [AXUIElement]) ?? []
        guard children.count <= budget - stack.count else { return nil }
        stack.append(contentsOf: children)
    }
    return found
}

private func videoID(_ page: AXUIElement) -> String? {
    let raw = attribute(page, "AXURL")
    guard let url = (raw as? URL) ?? URL(string: (raw as? String) ?? ""),
          url.scheme == "https", url.user == nil, url.password == nil, url.port == nil,
          ["youtube.com", "www.youtube.com"].contains(url.host ?? ""), url.path == "/watch",
          let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems else { return nil }
    let ids = items.filter { $0.name == "v" }
    guard ids.count == 1, let id = ids.first?.value, id.utf8.count == 11,
          id.range(of: "^[A-Za-z0-9_-]{11}$", options: .regularExpression) != nil else { return nil }
    return id
}

private func isSeek(_ item: AXUIElement) -> Bool {
    let names = ["seek slider", "seek", "ползунок перемотки", "перемотка", "шкала воспроизведения"]
    return ["AXTitle", "AXDescription"].contains { key in
        guard let label = attribute(item, key) as? String else { return false }
        return names.contains(label.lowercased())
    }
}

private func readVideo() -> (String, Int)? {
    guard AXIsProcessTrusted(), let pid = front() else { return nil }
    let browser = AXUIElementCreateApplication(pid)
    guard let window = focused(browser), let page = unique(window, page: true),
          let id = videoID(page), let slider = unique(page, page: false),
          let duration = (attribute(slider, "AXMaxValue") as? NSNumber)?.doubleValue,
          let seconds = (attribute(slider, "AXValue") as? NSNumber)?.doubleValue,
          seconds >= 0, seconds < duration, duration <= 86400,
          let selected = unique(window, page: true), CFEqual(page, selected),
          videoID(selected) == id, let current = focused(browser), CFEqual(window, current),
          front() == pid else { return nil }
    return (id, Int(seconds))
}

guard let (id, seconds) = readVideo() else { exit(1) }
print(#"{"id":"\#(id)","seconds":\#(seconds)}"#)
