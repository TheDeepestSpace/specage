import { describe, expect, it } from 'vitest';
import { createViewer, type ViewerIO } from '../src/imageviewer.js';

function fake() {
  const keys = new Set<(e: { key: string }) => void>();
  const log: string[] = [];
  const io: ViewerIO = {
    mount: () => log.push('mount'),
    unmount: () => log.push('unmount'),
    addKey: (f) => keys.add(f),
    removeKey: (f) => keys.delete(f),
    restoreFocus: () => log.push('focus'),
  };
  const press = (key: string) => [...keys].forEach((f) => f({ key }));
  return { io, keys, log, press };
}

describe('image viewer', () => {
  it('open shows it and listens for keys', () => {
    const t = fake();
    const v = createViewer(t.io);
    v.open();
    expect(v.isOpen).toBe(true);
    expect(t.log).toEqual(['mount']);
    expect(t.keys.size).toBe(1);
  });
  it('Esc closes, removes the listener and restores focus; other keys do not', () => {
    const t = fake();
    const v = createViewer(t.io);
    v.open();
    t.press('a');
    expect(v.isOpen).toBe(true);
    t.press('Escape');
    expect(v.isOpen).toBe(false);
    expect(t.keys.size).toBe(0);
    expect(t.log).toEqual(['mount', 'unmount', 'focus']);
  });
  it('the × button (close) closes once, even if called twice', () => {
    const t = fake();
    const v = createViewer(t.io);
    v.open();
    v.close();
    v.close();
    expect(t.log).toEqual(['mount', 'unmount', 'focus']);
    expect(t.keys.size).toBe(0);
  });
});
