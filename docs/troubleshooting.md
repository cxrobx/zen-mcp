# Troubleshooting

**`extension not connected` from a tool call**: the extension is between reconnect attempts. Check `about:addons` -> Preferences -> status pill. If it says `error`, look at the background console (`about:debugging` -> Inspect on this extension -> Console). Common: token mismatch, daemon not running, port wrong.

**`Missing host permission for the tab` on `screenshot_page`**: the host permission isn't granted. Toggle "Access your data for all websites" in the extension's Permissions tab.

**Storm of "replacing extension connection" in daemon log**: an old buggy version is still running alongside a new one (two background instances both reconnecting and replacing each other). Fully quit Zen and relaunch — should resolve. If it persists, uninstall and reinstall the extension.

**Port collision**: `--port 8766` (or any other free port) on the daemon, then update the extension's options URL.

**Token rotation**: `rm ~/.config/zen-mcp/auth.token` and restart the daemon. Paste the new value into the options page.

**`open -a` with a signed XPI shows no install banner**: first check the version in `about:addons`, since an upgrade that silently did nothing looks the same. If the version is unchanged after removing the old extension and trying again, serve the XPI with the right MIME type and point Zen at `http://127.0.0.1:8772/<file>.xpi`:

```sh
cd extension/web-ext-artifacts && \
  python3 -c "import http.server,socketserver; \
    h=http.server.SimpleHTTPRequestHandler; \
    h.extensions_map['.xpi']='application/x-xpinstall'; \
    socketserver.TCPServer(('127.0.0.1',8772),h).serve_forever()" &
```
