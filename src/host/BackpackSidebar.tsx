import React from 'react';
import type { BackpacksList } from './bridge';

export function BackpackSidebar({ list, activeId, onEnter, onMouseEnter, onMouseLeave, onReload, reloading, reloadError, onDiscardDeadWindows, cleaning, onSettings, cleanMode, onToggleCleanMode }: {
  onSettings?:()=>void;
  cleanMode?:boolean;
  onToggleCleanMode?:()=>void;
  onDiscardDeadWindows?:()=>void;
  cleaning?:boolean;
  onReload?:()=>void;
  reloading?:boolean;
  reloadError?:string;
  list: BackpacksList;
  activeId: string | null;
  onEnter: (id: string, newTab?: boolean) => void;
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
}): React.JSX.Element {
  const backpacks = list.backpacks.filter((backpack) => !backpack.archived);
  return <nav id="backpack-sidebar" className="backpack-sidebar" aria-label="Choose Backpack"
    onMouseEnter={onMouseEnter} onMouseLeave={onMouseLeave}>
    <p className="eyebrow">Backpacks</p>
    <div className="backpack-sidebar-list">
      {backpacks.map((backpack) => <button
        key={backpack.id}
        type="button"
        aria-current={backpack.id === activeId ? 'page' : undefined}
        // A click adds the Backpack as a new page instead of replacing the current one (creator, 2026-11-08).
        onClick={() => onEnter(backpack.id, true)}
        onMouseDown={(event) => { if (event.button === 1) event.preventDefault(); }}
        onAuxClick={(event) => { if (event.button === 1) { event.preventDefault(); onEnter(backpack.id, true); } }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && event.shiftKey) {
            event.preventDefault();
            onEnter(backpack.id, true);
          }
        }}
      >{backpack.name}</button>)}
      {backpacks.length === 0 && <p className="backpack-sidebar-empty">No Backpacks yet.</p>}
    </div>
    {onSettings&&<button type="button" className="secondary" onClick={onSettings}>Settings</button>}
    {onToggleCleanMode&&<button type="button" className="secondary" onClick={onToggleCleanMode}>{cleanMode?'Exit Clean Mode (F11)':'Clean Mode (F11)'}</button>}
    {onReload&&<button type="button" className="secondary" onClick={onReload} disabled={reloading}>{reloading?'Saving and reloading…':'↻ Reload Papers'}</button>}
    {onDiscardDeadWindows&&<button type="button" className="secondary" onClick={onDiscardDeadWindows} disabled={cleaning||reloading}>{cleaning?'Cleaning…':'Discard dead windows'}</button>}
    {reloadError&&<p role="alert">{reloadError}</p>}
  </nav>;
}
