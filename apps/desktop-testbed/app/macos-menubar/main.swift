// FocusTimer: a menu bar app with no Dock icon and no window at launch, the
// shape the desktop engine reads by its status items alone. Three status
// items: "Focus", titled, with a menu (a status line, an item that toggles, a
// submenu with a checked choice, an item that opens a window); an image-only
// one named by its tooltip, which shows a popover with a field and a list
// of 150 past notes, most of them out of view; and an image-only one named
// by its image's accessibility description.
// `-showSettings YES` opens the Settings window at launch.

import AppKit

final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private let focusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    private let noteItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    private let remindersItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    private let popover = NSPopover()
    private let noteField = NSTextField(string: "")
    private let savedLabel = NSTextField(labelWithString: "Nothing saved")
    // Longer than a list the desktop engine reads whole in an observation: the items out of view are counted there,
    // and read only for a locator. Buttons in a scroll view, not a table: AppKit lists a table's rows out of view
    // with none of their text.
    private let pastNotes = (1...150).map { "Past note \($0)" }
    private var settings: NSWindow?
    private var focusing = false
    private var minutes = 25

    func applicationDidFinishLaunching(_ notification: Notification) {
        focusItem.button?.title = "Focus"
        let menu = NSMenu()
        menu.delegate = self
        focusItem.menu = menu
        menuNeedsUpdate(menu)

        // An image drawn here has no accessibility description, as an app's own icon has none: with no title
        // either, the tooltip is all that names the item.
        let icon = NSImage(size: NSSize(width: 14, height: 14), flipped: false) { rect in
            NSBezierPath(ovalIn: rect.insetBy(dx: 2, dy: 2)).fill()
            return true
        }
        icon.isTemplate = true
        noteItem.button?.image = icon
        noteItem.button?.toolTip = "Quick note"
        noteItem.button?.target = self
        noteItem.button?.action = #selector(toggleNote(_:))
        remindersItem.button?.image = NSImage(systemSymbolName: "bell", accessibilityDescription: "Reminders")
        popover.behavior = .applicationDefined
        popover.contentViewController = noteController()

        if UserDefaults.standard.bool(forKey: "showSettings") {
            openSettings(self)
        }
    }

    // Built when the menu opens, as a menu bar app lists what it tracks.
    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        menu.addItem(NSMenuItem(title: focusing ? "Focusing for \(minutes) minutes" : "Idle", action: nil, keyEquivalent: ""))
        menu.addItem(item(focusing ? "Stop focus" : "Start focus", #selector(toggleFocus(_:))))
        let duration = NSMenuItem(title: "Duration", action: nil, keyEquivalent: "")
        let durations = NSMenu()
        for choice in [25, 50] {
            let entry = item("\(choice) minutes", #selector(pickDuration(_:)))
            entry.tag = choice
            entry.state = choice == minutes ? .on : .off
            durations.addItem(entry)
        }
        duration.submenu = durations
        menu.addItem(duration)
        menu.addItem(.separator())
        menu.addItem(item("Settings…", #selector(openSettings(_:))))
        menu.addItem(item("Quit FocusTimer", #selector(NSApplication.terminate(_:)), target: NSApp))
    }

    private func item(_ title: String, _ action: Selector, target: AnyObject? = nil) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: action, keyEquivalent: "")
        item.target = target ?? self
        return item
    }

    @objc private func toggleFocus(_ sender: Any) {
        focusing.toggle()
        showFocus()
    }

    private func showFocus() {
        focusItem.button?.title = focusing ? "Focus \(minutes):00" : "Focus"
    }

    @objc private func pickDuration(_ sender: NSMenuItem) {
        minutes = sender.tag
        showFocus()
    }

    @objc private func openSettings(_ sender: Any) {
        if settings == nil {
            let window = NSWindow(contentRect: NSRect(x: 240, y: 320, width: 320, height: 140), styleMask: [.titled, .closable], backing: .buffered, defer: false)
            window.title = "FocusTimer Settings"
            window.isReleasedWhenClosed = false
            let sound = NSButton(checkboxWithTitle: "Play a sound when focus ends", target: nil, action: nil)
            sound.frame = NSRect(x: 20, y: 80, width: 280, height: 24)
            let heading = NSTextField(labelWithString: "Focus sessions")
            heading.frame = NSRect(x: 20, y: 108, width: 280, height: 20)
            window.contentView?.addSubview(heading)
            window.contentView?.addSubview(sound)
            settings = window
        }
        settings?.orderFrontRegardless()
    }

    private func noteController() -> NSViewController {
        let controller = NSViewController()
        let view = NSView(frame: NSRect(x: 0, y: 0, width: 260, height: 230))
        noteField.placeholderString = "Note"
        noteField.frame = NSRect(x: 16, y: 190, width: 228, height: 24)
        let save = NSButton(title: "Save note", target: self, action: #selector(saveNote(_:)))
        save.frame = NSRect(x: 12, y: 154, width: 110, height: 28)
        savedLabel.setAccessibilityIdentifier("saved-note")
        savedLabel.frame = NSRect(x: 16, y: 130, width: 228, height: 18)
        let list = FlippedView(frame: NSRect(x: 0, y: 0, width: 210, height: 24 * pastNotes.count))
        list.setAccessibilityElement(true)
        list.setAccessibilityRole(.list)
        list.setAccessibilityLabel("Past notes")
        for (index, title) in pastNotes.enumerated() {
            let entry = NSButton(title: title, target: self, action: #selector(openPastNote(_:)))
            entry.isBordered = false
            entry.alignment = .left
            entry.frame = NSRect(x: 4, y: 24 * index, width: 200, height: 22)
            entry.setAccessibilityIdentifier("past-note-\(index + 1)")
            list.addSubview(entry)
        }
        let scroll = NSScrollView(frame: NSRect(x: 16, y: 10, width: 228, height: 110))
        scroll.hasVerticalScroller = true
        scroll.documentView = list
        view.addSubview(noteField)
        view.addSubview(save)
        view.addSubview(savedLabel)
        view.addSubview(scroll)
        controller.view = view
        return controller
    }

    @objc private func toggleNote(_ sender: NSStatusBarButton) {
        if popover.isShown {
            popover.performClose(sender)
        } else {
            popover.show(relativeTo: sender.bounds, of: sender, preferredEdge: .minY)
        }
    }

    @objc private func saveNote(_ sender: Any) {
        savedLabel.stringValue = noteField.stringValue.isEmpty ? "Nothing saved" : "Saved: \(noteField.stringValue)"
    }

    @objc private func openPastNote(_ sender: NSButton) {
        savedLabel.stringValue = "Opened \(sender.title)"
    }
}

/// A view laid out from the top, as a list reads.
final class FlippedView: NSView {
    override var isFlipped: Bool { true }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.run()
