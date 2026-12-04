const GUARD_KEY = '__deskpilotExitGuard';

export interface NavigationState {
  hasConnection: boolean;
  inChat: boolean;
  settingsOpen: boolean;
  confirmationOpen: boolean;
}
// Protect a selected host during initial connection and automatic reconnect too.
export function hasConnectionPage(hasHost: boolean, phase: string): boolean {
  return hasHost && phase !== 'unauthorized';
}

export type BackAction = 'cancel-confirmation' | 'close-settings' | 'show-list' | 'confirm-exit';

export function backAction(state: NavigationState): BackAction | null {
  if (state.confirmationOpen) return 'cancel-confirmation';
  if (state.settingsOpen) return 'close-settings';
  if (state.inChat) return 'show-list';
  return state.hasConnection ? 'confirm-exit' : null;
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
  let restoringEntry = false;
  // Browser Back can skip entries created before any user activation. Arm on a
  // real pointer/key interaction instead; opening a chat is not required.
  let activated = win.navigator?.userActivation?.hasBeenActive ?? false;
  const onInteraction = (event: Event) => {
    if (!event.isTrusted) return;
    activated = true;
    sync();
  };
  const marked = () => plainState(win.history.state)[GUARD_KEY] === true;
  const enabled = () => backAction(getState()) !== null;
  const ensureGuard = () => {
    if (!marked()) {
      win.history.pushState({ ...plainState(win.history.state), [GUARD_KEY]: true }, '', win.location.href);
    }
  };
  const sync = () => {
    if (removingEntry || restoringEntry) return;
    if (enabled()) {
      if (activated || win.navigator?.userActivation?.hasBeenActive) ensureGuard();
    }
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
    if (restoringEntry) {
      restoringEntry = false;
      if (marked()) {
        const action = backAction(getState());
        if (action) onBack(action);
        sync();
      }
      return;
    }
    if (marked()) { sync(); return; }
    const action = backAction(getState());
    if (!action) return;
    // Reuse the existing forward entry. Creating a new entry from popstate can
    // make it skippable by browser UI Back (no fresh user activation), so the
    // next Back could leave without another popstate. Do not pushState here.
    restoringEntry = true;
    win.history.forward();
  };
  win.addEventListener('popstate', onPopState);
  win.addEventListener('pageshow', sync);
  win.addEventListener('pointerup', onInteraction);
  win.addEventListener('keydown', onInteraction);
  sync();
  return {
    sync,
    dispose() {
      win.removeEventListener('popstate', onPopState);
      win.removeEventListener('pageshow', sync);
      win.removeEventListener('pointerup', onInteraction);
      win.removeEventListener('keydown', onInteraction);
    },
  };
}
