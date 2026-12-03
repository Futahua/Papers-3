import React from 'react';

import { host, type BuildIdentity, type UpdateState } from './bridge';
import { DevicesCard } from './DevicesCard';

/**
 * "Updates" — Papers keeping itself current.
 *
 * Papers checks its GitHub releases shortly after launch. This card stays quiet
 * unless something is actually happening: a newer version downloading, or one
 * downloaded and waiting for the creator to restart. Papers never restarts
 * itself while the creator may have live work open.
 */
function UpdatesCard(): React.JSX.Element {
  const [update, setUpdate] = React.useState<UpdateState>({ stage: 'idle' });
  const [checking, setChecking] = React.useState(false);

  React.useEffect(() => {
    let live = true;
    void host()
      .app.updateStatus()
      .then((value) => {
        if (live) setUpdate(value);
      })
      .catch(() => {
        /* An older build with no updater; leave the card idle. */
      });
    const stop = host().events.onUpdateStatus((value) => setUpdate(value));
    return () => {
      live = false;
      stop();
    };
  }, []);

  const check = React.useCallback((): void => {
    setChecking(true);
    void host()
      .app.checkForUpdate()
      .then((value) => setUpdate(value))
      .catch(() => undefined)
      .finally(() => setChecking(false));
  }, []);

  const ready = update.stage === 'ready';
  const downloading = update.stage === 'downloading';

  return (
    <div className="settings-card">
      <span className="label">Updates</span>
      <strong>
        {ready
          ? `Papers ${update.version ?? ''} is ready to install`
          : downloading
            ? `Downloading Papers ${update.version ?? ''}…`
            : 'Papers is up to date'}
      </strong>
      {downloading && typeof update.percent === 'number' ? (
        <div className="update-track">
          <div className="update-bar" style={{ width: `${Math.max(3, update.percent)}%` }} />
        </div>
      ) : null}
      <small>
        {ready
          ? 'Restart Papers to finish updating. Your Backpacks and settings are not affected.'
          : downloading
            ? 'Papers is downloading in the background. You can keep working.'
            : 'Papers checks for a newer version shortly after it opens, and downloads it in the background.'}
      </small>
      <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
        {ready ? (
          <button onClick={() => void host().app.installUpdate()}>Restart and update</button>
        ) : (
          <button className="secondary" onClick={check} disabled={checking || downloading}>
            {checking ? 'Checking…' : 'Check for updates'}
          </button>
        )}
      </div>
    </div>
  );
}

/** Show the build time in the reader's own locale; leave `unknown` alone. */
function readableTime(value: string): string {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString();
}

/**
 * "This build" — the card that makes two machines comparable.
 *
 * Papers runs on more than one computer and every copy reported `1.0.0`, so
 * there was no way to tell whether two machines were running the same Papers.
 * The commit is the part that actually answers that; the folders show which
 * copy is which when they differ.
 */
function ThisBuildCard(): React.JSX.Element {
  const [build, setBuild] = React.useState<BuildIdentity | null>(null);
  const [copied, setCopied] = React.useState(false);

  React.useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const value = await host().app.buildIdentity();
        if (live) setBuild(value);
      } catch {
        /* Leave the card in its loading state rather than inventing a version. */
      }
    })();
    return () => {
      live = false;
    };
  }, []);

  const copy = React.useCallback((): void => {
    if (!build) return;
    const report = [
      `Papers ${build.version}`,
      `commit ${build.commit}${build.branch === 'unknown' ? '' : ` (${build.branch})`}`,
      `built ${readableTime(build.builtAt)}`,
      `machine ${build.machine}`,
      `installed at ${build.installDir}`,
      `data at ${build.dataDir}`,
    ].join('\n');
    void navigator.clipboard.writeText(report).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  }, [build]);

  return (
    <div className="settings-card">
      <span className="label">This build</span>
      {build ? (
        <>
          <strong>{build.summary}</strong>
          <dl className="build-facts">
            <dt>Version</dt>
            <dd className="value">{build.version}</dd>
            <dt>Commit</dt>
            <dd className="value">
              {build.commit}
              {build.branch !== 'unknown' && build.commit !== 'unknown' ? ` (${build.branch})` : ''}
            </dd>
            <dt>Built</dt>
            <dd className="value">{readableTime(build.builtAt)}</dd>
            <dt>Machine</dt>
            <dd className="value">{build.machine}</dd>
            <dt>Installed at</dt>
            <dd className="value">{build.installDir}</dd>
            <dt>Data at</dt>
            <dd className="value">{build.dataDir}</dd>
          </dl>
          <small>
            To check whether two machines are running the same Papers, compare the commit — it is
            the same on identical builds and different on different ones. {!build.packaged && 'This is a development run, not an installed build. '}
            {build.commit === 'unknown'
              ? 'This build carries no commit mark, so it was made before Papers began stamping builds.'
              : build.commit.endsWith('+local')
                ? 'The “+local” mark means this build included edits that were not committed, so it matches no other machine exactly.'
                : ''}
          </small>
          <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
            <button className="secondary" onClick={copy}>
              {copied ? 'Copied' : 'Copy build details'}
            </button>
          </div>
        </>
      ) : (
        <small>Reading build details…</small>
      )}
    </div>
  );
}


export function SettingsPane(): React.JSX.Element {
  const [transparentWindow, setTransparentWindow] = React.useState(false);
  const [cleanMode, setCleanMode] = React.useState(false);
  const [settingsLoaded, setSettingsLoaded] = React.useState(false);
  const [windowBounds, setWindowBounds] = React.useState<
    { x: number; y: number; width: number; height: number } | null
  >(null);
  const [boundsStatus, setBoundsStatus] = React.useState<string | null>(null);

  React.useEffect(() => {
    void host().settings.get().then((settings) => {
      setTransparentWindow(settings.transparentWindow);
      setCleanMode(Boolean(settings.cleanMode));
      setWindowBounds(settings.windowBounds ?? null);
      document.documentElement.dataset.transparentWindow = String(settings.transparentWindow);
      document.documentElement.dataset.cleanMode = String(Boolean(settings.cleanMode));
      setSettingsLoaded(true);
    }).catch(() => setSettingsLoaded(true));
    return host().events.onCleanModeChanged(({ enabled }) => {
      setCleanMode(Boolean(enabled));
      document.documentElement.dataset.cleanMode = String(Boolean(enabled));
    });
  }, []);

  const changeTransparency = (enabled: boolean): void => {
    setTransparentWindow(enabled);
    document.documentElement.dataset.transparentWindow = String(enabled);
    void host().settings.setTransparentWindow(enabled);
  };

  const changeCleanMode = (enabled: boolean): void => {
    setCleanMode(enabled);
    document.documentElement.dataset.cleanMode = String(enabled);
    void host().settings.setCleanMode(enabled);
  };

  const saveWindowSize = (): void => {
    void host().settings.saveWindowBounds().then((bounds) => {
      setWindowBounds(bounds);
      setBoundsStatus(bounds ? 'Saved.' : 'Could not read the window size.');
    }).catch(() => setBoundsStatus('Could not save the window size.'));
  };

  const clearWindowSize = (): void => {
    void host().settings.clearWindowBounds().then(() => {
      setWindowBounds(null);
      setBoundsStatus('Cleared. Papers will open at its default size.');
    }).catch(() => setBoundsStatus('Could not clear the saved size.'));
  };

  return (
    <div className="pane">
      <div className="pane-inner">
        <div className="pane-head">
          <h1>Settings</h1>
          <p>Papers application settings.</p>
        </div>

        <div className="settings-grid">
          <UpdatesCard />

          <ThisBuildCard />
          <DevicesCard />

          <div className="settings-card">
            <span className="label">Appearance</span>
            <strong>Warm paper</strong>
            <small>Papers uses a single calm, tactile desktop theme across every surface.</small>
            <label className="settings-toggle">
              <input
                type="checkbox"
                checked={transparentWindow}
                disabled={!settingsLoaded}
                onChange={(event) => changeTransparency(event.target.checked)}
              />
              <span>Transparent window</span>
            </label>
            <small>Shows the desktop through Papers and unpainted Backpack pages. Restart Papers for this choice to take effect.</small>
            <label className="settings-toggle" style={{ marginTop: 8 }}>
              <input
                type="checkbox"
                checked={cleanMode}
                disabled={!settingsLoaded}
                onChange={(event) => changeCleanMode(event.target.checked)}
              />
              <span>Clean mode (F11)</span>
            </label>
            <small>Hides the top Papers strip and window controls across all active Papers windows. Double-click blank space in any pane tab strip (or press F11) to toggle.</small>
          </div>

          <div className="settings-card">
            <span className="label">Window size</span>
            <strong>
              {windowBounds
                ? `${windowBounds.width} x ${windowBounds.height} saved`
                : 'Default size'}
            </strong>
            <small>
              Size and place the Papers window how you want it — including stretched across
              several monitors — then save it. Papers reopens at that size every launch. If a
              monitor is disconnected, the window is pulled back onto a screen you can still reach.
            </small>
            <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
              <button type="button" onClick={saveWindowSize} disabled={!settingsLoaded}>
                Save current window size
              </button>
              <button
                type="button"
                className="secondary"
                onClick={clearWindowSize}
                disabled={!settingsLoaded || !windowBounds}
              >
                Reset to default
              </button>
            </div>
            {boundsStatus ? <small>{boundsStatus}</small> : null}
          </div>

          <div className="settings-card">
            <span className="label">Backpacks</span>
            <strong>Names are saved locally</strong>
            <small>
              Backpack names persist on this machine and are restored when you reopen Papers. Papers
              stores only the names you create — no folders, covers or contents are invented.
            </small>
          </div>

          <div className="settings-card">
            <span className="label">Tools</span>
            <strong>Reserved, not yet defined</strong>
            <small>Tools remain a permanent destination while their contract is shaped through use.</small>
          </div>
        </div>
      </div>
    </div>
  );
}
