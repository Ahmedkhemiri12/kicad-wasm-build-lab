#!/usr/bin/env python3
"""Add an optional, same-origin editor bridge. Shell UI and styles live outside PCBJam."""
from pathlib import Path
import os
import sys

file = Path(sys.argv[1]) / "web/standalone/src/components/WasmTool.tsx"
source = file.read_text(encoding="utf-8")
clear = '      if (!awareness) {\n        setPeers([]);\n'
expose = '      (win as { __pcbjamPresence?: typeof presence }).__pcbjamPresence = presence;\n'
cross_app = '          (tool === "pcbnew" || tool === "eeschema" || tool === "pl_editor") &&\n          !collabOptOut &&'
comments = '          (tool === "pcbnew" || tool === "eeschema") && !collabOptOut'
local_comments = '    const startComments = (doc: import("yjs").Doc | undefined, docPath: string) => {\n'
sidecar_rooms = '        if (!readOnly && !collabOptOut && yjsProviderConfig().kind !== "none") {'
cross_probe = '        const crossProbe = isProbeTool(tool)\n'
anchors = [clear, expose, cross_app, comments, local_comments, sidecar_rooms]
shell_probe = os.environ.get("E5_SHELL_CROSS_PROBE") == "1"
if not shell_probe:
    anchors.append(cross_probe)
for anchor in anchors:
    if source.count(anchor) != 1:
        raise RuntimeError(f"Unexpected pinned editor context at {anchor!r}")
source = source.replace(clear, '''      if (!awareness) {
        Reflect.deleteProperty(win, "__electronicsShell");
        setPeers([]);
''')
source = source.replace(cross_app, cross_app.replace(
    '!collabOptOut', 'import.meta.env.VITE_ELECTRONICS_SHELL !== "1" && !collabOptOut'))
source = source.replace(comments, comments.replace(
    '!collabOptOut', 'import.meta.env.VITE_ELECTRONICS_SHELL !== "1" && !collabOptOut'))
source = source.replace(local_comments, local_comments +
    '      if (import.meta.env.VITE_ELECTRONICS_SHELL === "1") return;\n')
source = source.replace(sidecar_rooms, sidecar_rooms.replace(
    '!readOnly', 'import.meta.env.VITE_ELECTRONICS_SHELL !== "1" && !readOnly'))
if not shell_probe:
    source = source.replace(cross_probe, cross_probe.replace(
        'isProbeTool(tool)', 'import.meta.env.VITE_ELECTRONICS_SHELL !== "1" && isProbeTool(tool)'))
source = source.replace(expose, expose + '''      if (import.meta.env.VITE_ELECTRONICS_SHELL === "1") {
        Object.assign(win, {
          __electronicsShell: {
            peers: () => presence.peers().map((peer) => ({
              userId: peer.user.id,
              name: peer.user.name,
              color: peer.user.color,
              presenting: awareness.getStates().get(peer.clientId)?.presenting === true,
            })),
            follow: (userId: string | null) => {
              const handle = followRef.current;
              if (!handle) return false;
              if (userId === null) {
                handle.unfollow();
                return true;
              }
              const peer = presence.peers().find((candidate) => candidate.user.id === userId);
              if (!peer) return false;
              handle.follow({ userId, clientId: peer.clientId, name: peer.user.name });
              return true;
            },
            present: (enabled: boolean) => {
              if (!awareness.getLocalState()) return false;
              awareness.setLocalStateField("presenting", enabled);
              return true;
            },
          },
        });
      }
''')
file.write_text(source, encoding="utf-8", newline="\n")

# Classroom sessions use only the authenticated WebSocket. The upstream
# memory-recovery tab census is the other default BroadcastChannel caller.
census = Path(sys.argv[1]) / "web/standalone/src/recovery/tab-census.ts"
source = census.read_text(encoding="utf-8")
channel_factory = "const defaultFactory: ChannelFactory = (name) => {\n"
if source.count(channel_factory) != 1:
    raise RuntimeError("Unexpected pinned tab census factory")
source = source.replace(channel_factory, channel_factory +
    '  if (import.meta.env.VITE_ELECTRONICS_SHELL === "1") return null;\n')
census.write_text(source, encoding="utf-8", newline="\n")
