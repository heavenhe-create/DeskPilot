import React, { createContext, useContext, useEffect, useRef } from 'react';

// One stack per App instance; nested overlays consume Back before page navigation.
export class BackLayerStack {
  private layers: Array<() => void> = [];
  register(close: () => void) {
    this.layers.push(close);
    return () => { this.layers = this.layers.filter((layer) => layer !== close); };
  }
  dismiss() {
    const close = this.layers.pop();
    if (!close) return false;
    close();
    return true;
  }
}
const Context = createContext<BackLayerStack | null>(null);
export const BackLayerProvider: React.FC<React.PropsWithChildren> = ({ children }) => {
  const stack = useRef(new BackLayerStack());
  return <Context.Provider value={stack.current}>{children}</Context.Provider>;
};
export function useBackLayers() { return useContext(Context); }
export function useBackLayer(open: boolean, close: () => void) {
  const stack = useBackLayers();
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    if (open) return stack?.register(() => closeRef.current());
  }, [open, stack]);
}
