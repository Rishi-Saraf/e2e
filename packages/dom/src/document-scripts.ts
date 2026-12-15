/**
 * The scripts a document runs before its own, for the reader: page code as
 * source text, registered by each engine the way its protocol does it
 * (a context init script, a preload script, a script to evaluate on every
 * new document).
 */

/**
 * Where the init script below records closed shadow roots, keyed by host, and
 * where the in-page reader looks for them. The reader is serialized into the
 * page and cannot import this constant, so the literal is repeated inside it;
 * the two must agree, like `SECURE_FIELD_SELECTOR` on both sides of masking.
 *
 * The record is a `WeakMap` from host to root with one own property beside
 * the map: `count`, the number of closed roots the document has attached. It
 * lets a selector engine answer for a document without closed roots without
 * walking it.
 */
export const CLOSED_SHADOW_ROOTS_KEY = 'e2e.closedShadowRoots';

/**
 * Init script that keeps every closed shadow root reachable for the
 * reader. A closed root hides its tree from `element.shadowRoot`, so a checkout
 * button a third-party widget renders that way is on screen for a person yet
 * absent from the walk. `attachShadow` is the one way a script creates such a
 * root; wrapping it before any page script runs records host and root in a
 * WeakMap under a well-known symbol, which the reader consults where it reads
 * `shadowRoot`, and counts the roots attached so far. The map is keyed by the
 * host element and never enumerated, so it holds nothing alive and changes
 * nothing the page can observe about the root itself. Declarative
 * `<template shadowrootmode="closed">` roots are parsed rather than attached
 * and stay out of reach.
 */
export const CLOSED_SHADOW_ROOTS_INIT_SCRIPT = `(() => {
  const key = Symbol.for(${JSON.stringify(CLOSED_SHADOW_ROOTS_KEY)});
  if (Object.prototype.hasOwnProperty.call(globalThis, key)) return;
  const roots = new WeakMap();
  Object.defineProperty(roots, 'count', { value: 0, enumerable: false, configurable: false, writable: true });
  Object.defineProperty(globalThis, key, { value: roots, enumerable: false, configurable: false, writable: false });
  const attachShadow = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function (init) {
    const root = attachShadow.call(this, init);
    if (root.mode === 'closed') {
      roots.set(this, root);
      roots.count += 1;
    }
    return root;
  };
})();`;

/*
 * The order modal dialogs were shown in: a modal `<dialog>` makes everything
 * outside it inert, and only the one shown last stays live when several are
 * open, which neither tree order nor `dialog:modal` tells apart.
 */

/**
 * Where the init script below records each modal dialog's show order, and
 * where the in-page reader looks for it. The reader is serialized into the
 * page and cannot import this constant, so the literal is repeated inside it;
 * the two must agree, like `CLOSED_SHADOW_ROOTS_KEY`.
 */
const MODAL_ORDER_KEY = 'e2e.modalDialogOrder';

/**
 * Init script that numbers each opening of a dialog that
 * `showModal()` has shown: a `WeakMap` from dialog to the count of openings
 * so far, under a well-known symbol, so the highest number among the open
 * modal dialogs is the one on top. Such a dialog can open again without
 * `showModal()` (a `show-modal` command), so the first `showModal()` call
 * also listens for the dialog's `beforetoggle` to `open`, which every
 * opening fires before it happens, and numbers it there; a browser that fires
 * none on a dialog is numbered by the call itself. A call on a dialog already
 * open records nothing: on a modal one it changes nothing, and on one shown
 * without a modal it throws, as it does on a dialog that is not connected. A
 * dialog no `showModal()` call has seen gets no number, and the reader reads
 * the order as unknown. Keyed by the dialog and never enumerated, so it holds
 * nothing alive. A browser without `showModal` gets no record, and the reader
 * goes by focus alone.
 */
export const MODAL_ORDER_INIT_SCRIPT = `(() => {
  const key = Symbol.for(${JSON.stringify(MODAL_ORDER_KEY)});
  if (Object.prototype.hasOwnProperty.call(globalThis, key)) return;
  if (typeof HTMLDialogElement === 'undefined' || typeof HTMLDialogElement.prototype.showModal !== 'function') return;
  const order = new WeakMap();
  const watched = new WeakSet();
  const pending = [];
  let opened = 0;
  Object.defineProperty(globalThis, key, { value: order, enumerable: false, configurable: false, writable: false });
  const listen = EventTarget.prototype.addEventListener;
  const number = (dialog) => {
    opened += 1;
    order.set(dialog, opened);
  };
  const flushPending = () => {
    for (let i = 0; i < pending.length; ) {
      const dialog = pending[i];
      if (dialog.open) {
        pending.splice(i, 1);
        number(dialog);
      } else {
        i += 1;
      }
    }
  };
  const showModal = HTMLDialogElement.prototype.showModal;
  HTMLDialogElement.prototype.showModal = function () {
    const dialog = this;
    if (!watched.has(dialog)) {
      watched.add(dialog);
      listen.call(dialog, 'beforetoggle', (event) => {
        if (event.newState === 'open') {
          flushPending();
          if (!pending.includes(dialog)) number(dialog);
        }
      });
    }
    const opens = !dialog.open;
    flushPending();
    const tracked = opens && !pending.includes(dialog);
    if (tracked) pending.push(dialog);
    try {
      return showModal.call(dialog);
    } finally {
      flushPending();
      if (tracked) {
        const idx = pending.indexOf(dialog);
        if (idx !== -1) pending.splice(idx, 1);
      }
    }
  };
})();`;

/** Every script the reader depends on, in the order a document runs them. */
export const READER_INIT_SCRIPTS: readonly string[] = [CLOSED_SHADOW_ROOTS_INIT_SCRIPT, MODAL_ORDER_INIT_SCRIPT];
