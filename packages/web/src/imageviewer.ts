import { h } from './dom.js';

/** Side effects of the image viewer, injectable so open/close logic is testable without a DOM. */
export interface ViewerIO {
  mount(): void;
  unmount(): void;
  addKey(fn: (e: { key: string }) => void): void;
  removeKey(fn: (e: { key: string }) => void): void;
  restoreFocus(): void;
}

export function createViewer(io: ViewerIO) {
  let isOpen = false;
  const onKey = (e: { key: string }) => {
    if (e.key === 'Escape') close();
  };
  function close() {
    if (!isOpen) return;
    isOpen = false;
    io.removeKey(onKey);
    io.unmount();
    io.restoreFocus();
  }
  function open() {
    if (isOpen) return;
    isOpen = true;
    io.mount();
    io.addKey(onKey);
  }
  return {
    open,
    close,
    get isOpen() {
      return isOpen;
    },
  };
}

/** Show `src` centred over a dimmed backdrop; Esc, the × button or a backdrop click closes it. */
export function showImage(src: string, from: HTMLElement) {
  const viewer = createViewer({
    mount: () => {
      document.body.append(overlay);
      x.focus();
    },
    unmount: () => overlay.remove(),
    addKey: (fn) => document.addEventListener('keydown', fn),
    removeKey: (fn) => document.removeEventListener('keydown', fn),
    restoreFocus: () => from.focus(),
  });
  const x = h(
    'button',
    {
      class: 'viewer-x',
      type: 'button',
      'aria-label': 'Close image',
      onclick: () => viewer.close(),
    },
    '×',
  );
  const overlay = h(
    'div',
    {
      class: 'viewer',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': 'Image',
      onclick: (e: Event) => {
        if (e.target === overlay) viewer.close();
      },
    },
    h('div', { class: 'viewer-frame' }, h('img', { src, alt: 'attached image' }), x),
  );
  viewer.open();
}
