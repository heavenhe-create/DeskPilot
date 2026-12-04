const GUARD_KEY = '__deskpilotExitGuard';

export interface NavigationState {
  connected: boolean;
  inChat: boolean;
  settingsOpen: boolean;
  confirmationOpen: boolean;
}
export type BackAction = 'cancel-confirmation' | 'close-settings' | 'show-list' | 'confirm-exit';

export function backAction(state: NavigationState): BackAction | null {
  if (state.confirmationOpen) return 'cancel-confirmation';
  if (state.settingsOpen) return 'close-settings';
  if (state.inChat) return 'show-list';
  return state.connected ? 'confirm-exit' : null;
}

function plainState(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object') return {};
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null
    ? value as Record<string, unknown> : {};
}

/** One bounded same-document entry maps Back to the current UI state.
 * No beforeunload or synchronous native dialogs: refresh and tab close stay native.
 * Confirming exit is an application disconnect, not an attempt to close a PWA.
 */
export function installExitGuard(
  win: Window,
  getState: () => NavigationState,
  onBack: (action: BackAction) => void,
) {
  let removingEntry = false;
  const marked = () => plainState(win.history.state)[GUARD_KEY] === true;
  const enabled = () => backAction(getState()) !== null;
  const ensureGuard = () => {
    if (!marked()) {
      win.history.pushState({ ...plainState(win.history.state), [GUARD_KEY]: true }, '', win.location.href);
    }
  };
  const sync = () => {
    if (removingEntry) return;
    if (enabled()) ensureGuard();
    else if (marked()) {
      // Consume only our own extra entry; even a standalone PWA has its base entry.
      removingEntry = true;
      win.history.back();
    }
  };
  const onPopState = () => {
    if (removingEntry) {
      removingEntry = false;
      sync();
      return;
    }
    if (marked()) { sync(); return; }
    const action = backAction(getState());
    if (!action) return;
    // Restore before rendering the asynchronous in-page confirmation. Repeated Back
    // never grows the stack and can dismiss that dialog like any other overlay.
    ensureGuard();
    onBack(action);
  };
  win.addEventListener('popstate', onPopState);
  win.addEventListener('pageshow', sync);
  sync();
  return {
    sync,
    dispose() {
      win.removeEventListener('popstate', onPopState);
      win.removeEventListener('pageshow', sync);
    },
  };
}
