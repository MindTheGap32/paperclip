---
name: ghostwire
description: >
  Browse the web using GhostWire — a real Chrome browser running on a shared
  Windows VM. Open tabs, click elements, fill forms, take screenshots, run JS,
  and extract data. Use when you need to interact with websites, verify deployed
  UIs, or automate browser tasks. Each agent has isolated tabs.
---

# GhostWire — Browser Automation

You have access to a real Chrome browser via the `gw` command. The browser runs on a shared Windows VM with the GhostWire extension installed. Each agent gets isolated tabs — you cannot see or interfere with other agents' tabs.

## Quick Reference

```bash
# Open a tab (auto-reserved for you)
gw newtab "https://example.com" "my-tab"   # Returns tabId (e.g. 42)

# All tab commands require a tab ID
gw <tabId> dom                    # Get interactive elements with IDs
gw <tabId> click <id>             # Click element by its gw-id
gw <tabId> type <id> "text"       # Type into an input field
gw <tabId> scroll down 800        # Scroll (up/down/left/right)
gw <tabId> navigate "https://..." # Navigate within tab
gw <tabId> screenshot             # Save screenshot to disk
gw <tabId> eval "document.title"  # Run JS in the page
gw <tabId> wait 2000              # Wait (milliseconds)
gw <tabId> sendkey "Enter"        # Send a keyboard key
gw <tabId> clickxy <x> <y>        # Click at coordinates
gw <tabId> clicksel "css-sel"     # Click element by CSS selector

# Tab management
gw tabs                           # List YOUR reserved tabs only
gw newtab "https://..." "name"    # Open new tab (auto-reserved)
gw newtab "https://..." "name" --window <windowId>
                                  # Open tab in a specific window
gw closetab <tabId>               # Close and release a tab
gw nametab <tabId> "New Name"     # Rename a tab
gw reservations                   # Show all agents' tab reservations

# Window management
gw newwindow "https://..." "name" 1024 768   # Open new Chrome window (url, name, width, height)
gw closewindow <windowId>                    # Close a window
gw focuswindow <windowId>                    # Focus a window
gw resizewindow <windowId> 800 600           # Resize a window
gw windows                                   # List all windows
gw mywindows                                 # List YOUR reserved windows
```

## Workflow

1. **Always open a new tab first** with `gw newtab <url> "name"` — note the returned tabId
2. **Always run `gw <tabId> dom` before clicking or typing** — element IDs change on every snapshot
3. **Use `gw <tabId> screenshot`** to visually verify page state — screenshots save to `~/.local/share/ghostwire/screenshots/`
4. **Clean up** with `gw closetab <tabId>` when done

## Important Notes

- All output is JSON — parse it to extract information
- Element IDs from `dom` are ephemeral — always re-run `dom` before interacting
- Wait between rapid actions (`gw <tabId> wait 1000`) to let pages settle after navigation or clicks
- Screenshots are saved as PNG files — use the Read tool to view them
- Tab and window isolation is automatic via `GW_AGENT_ID` — you only see your own tabs and windows
- Use `gw newwindow` to create isolated Chrome windows for your work — useful for consistent screenshot dimensions and separating contexts
- If `gw` returns `{"error": "Cannot connect to GhostWire server"}`, the GhostWire server on the Windows VM may be down — report this to the user
