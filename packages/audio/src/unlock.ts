const UNLOCK_EVENTS = ['pointerdown', 'keydown', 'touchstart', 'mousedown', 'click'] as const;

export interface AudioUnlockHandle {
  readonly unlocked: boolean;
  dispose(): void;
}

export function attachAutoUnlock(
  context: AudioContext,
  resumeFn: () => Promise<void>,
  onUnlocked?: () => void,
): AudioUnlockHandle {
  let unlocked = (context.state as string) === 'running';
  let disposed = false;

  if (unlocked || typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return {
      get unlocked() {
        return unlocked;
      },
      dispose() {},
    };
  }

  const cleanup = (): void => {
    for (const evName of UNLOCK_EVENTS) {
      window.removeEventListener(evName, onGesture, true);
    }
  };

  const onGesture = (): void => {
    if (disposed || unlocked) {
      cleanup();
      return;
    }
    void resumeFn()
      .then(() => {
        if ((context.state as string) === 'running' && !unlocked) {
          unlocked = true;
          cleanup();
          onUnlocked?.();
        }
      })
      .catch(() => {});
  };

  const onStateChange = (): void => {
    if ((context.state as string) === 'running' && !unlocked) {
      unlocked = true;
      cleanup();
      onUnlocked?.();
    }
  };

  for (const evName of UNLOCK_EVENTS) {
    window.addEventListener(evName, onGesture, { capture: true, passive: true });
  }
  if (typeof context.addEventListener === 'function') {
    context.addEventListener('statechange', onStateChange);
  }

  return {
    get unlocked() {
      return unlocked;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      cleanup();
      if (typeof context.removeEventListener === 'function') {
        context.removeEventListener('statechange', onStateChange);
      }
    },
  };
}
