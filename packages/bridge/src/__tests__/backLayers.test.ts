import { describe, expect, it, vi } from 'vitest';
import { BackLayerStack } from '../../../web/src/lib/backLayers';

describe('Back overlay stack', () => {
  it('dismisses the latest layer first, then allows page navigation', () => {
    const stack = new BackLayerStack(); const calls: string[] = [];
    const removeDrawer = stack.register(() => calls.push('drawer'));
    const removeCreate = stack.register(() => calls.push('create'));
    expect(stack.dismiss()).toBe(true); removeCreate();
    expect(stack.dismiss()).toBe(true); removeDrawer();
    expect(stack.dismiss()).toBe(false);
    expect(calls).toEqual(['create', 'drawer']);
  });
  it('removes stale layers on unmount and isolates separate App instances', () => {
    const a = new BackLayerStack(); const b = new BackLayerStack(); const close = vi.fn();
    const remove = a.register(close); expect(b.dismiss()).toBe(false);
    remove(); remove(); expect(a.dismiss()).toBe(false); expect(close).not.toHaveBeenCalled();
  });
});
