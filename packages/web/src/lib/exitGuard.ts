const GUARD_KEY = '__deskpilotExitGuard';

/** Best-effort navigation protection; mobile browsers may skip beforeunload. */
export function installExitGuard(win: Window): () => void {
  let leaving = false;

  const ensureGuard = () => {
    if (!win.history.state?.[GUARD_KEY]) {
      win.history.pushState({ ...win.history.state, [GUARD_KEY]: true }, '', win.location.href);
    }
  };

  const onBeforeUnload = (event: BeforeUnloadEvent) => {
    if (leaving) return;
    event.preventDefault();
    // Browsers supply their own confirmation text and require prior interaction.
    event.returnValue = '';
  };

  const onPopState = () => {
    if (leaving || win.history.state?.[GUARD_KEY]) return;
    if (win.confirm('确定离开 DeskPilot 吗？')) {
      leaving = true;
      // The first Back consumed our extra entry; continue to the previous page.
      win.history.back();
    } else {
      ensureGuard();
    }
  };

  const onPageShow = () => {
    leaving = false;
    ensureGuard();
  };

  ensureGuard();
  win.addEventListener('beforeunload', onBeforeUnload);
  win.addEventListener('popstate', onPopState);
  win.addEventListener('pageshow', onPageShow);
  return () => {
    win.removeEventListener('beforeunload', onBeforeUnload);
    win.removeEventListener('popstate', onPopState);
    win.removeEventListener('pageshow', onPageShow);
  };
}
