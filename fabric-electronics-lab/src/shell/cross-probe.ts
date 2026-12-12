import { useEffect, useMemo, useRef, type RefObject } from 'react';

type Tool = 'pcbnew' | 'eeschema';
type Pane = 'PCB' | 'Schematic';
type QueuedProbe = { to: Tool; command: string; expires: number };
const channel = 'fabric-electronics/cross-probe/v1';
const probeWindowMs = 120_000;

function isSelection(command: unknown): command is string {
  return typeof command === 'string' && command.length <= 960 &&
    /^\$SELECT: [01],[FSP][^,\p{Cc}]+(?:,[FSP][^,\p{Cc}]+)*$/u.test(command) &&
    new TextEncoder().encode(command).length <= 960;
}

/**
 * Scope the handoff to this workspace and its one mounted editor. Keep a
 * normal selection queued until its other pane opens. An explicit native
 * Select on PCB/Schematic action opens that pane inside this same workspace.
 */
export function useShellCrossProbe(frame: RefObject<HTMLIFrameElement>, settings: {
  projectId: string; userId: string; tool: Pane; editorUrl: string; canDrive: boolean;
  hasCounterpart: boolean; select: (pane: Pane) => void;
}) {
  const { projectId, userId, tool, editorUrl, canDrive, hasCounterpart, select } = settings;
  const instance = useMemo(() => crypto.randomUUID(), [projectId, userId, editorUrl, canDrive]);
  const pending = useRef<QueuedProbe>();
  const selectRef = useRef(select);
  selectRef.current = select;

  useEffect(() => { pending.current = undefined; }, [projectId, userId]);
  useEffect(() => {
    const nativeTool = tool === 'PCB' ? 'pcbnew' : 'eeschema';
    const counterpart = nativeTool === 'pcbnew' ? 'eeschema' : 'pcbnew';
    const origin = window.location.origin;
    const receive = (event: MessageEvent) => {
      const current = frame.current?.contentWindow;
      if (!current || event.origin !== origin || event.source !== current) return;
      const value = event.data;
      if (!value || typeof value !== 'object' || value.channel !== channel || value.instance !== instance ||
          value.projectId !== projectId || value.userId !== userId || value.tool !== nativeTool) return;
      if (value.type === 'ready') {
        const probe = pending.current;
        if (!probe) return;
        if (probe.expires <= performance.now()) { pending.current = undefined; return; }
        if (probe.to !== nativeTool) return;
        pending.current = undefined;
        current.postMessage({ channel, instance, projectId, userId, tool: nativeTool, type: 'deliver',
          command: probe.command }, origin);
      } else if (hasCounterpart && value.type === 'selection' && value.to === counterpart &&
          isSelection(value.command) && typeof value.explicit === 'boolean') {
        pending.current = { to: counterpart, command: value.command, expires: performance.now() + probeWindowMs };
        if (value.explicit) selectRef.current(counterpart === 'pcbnew' ? 'PCB' : 'Schematic');
      }
    };
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, [frame, hasCounterpart, instance, projectId, tool, userId]);
  return instance;
}
