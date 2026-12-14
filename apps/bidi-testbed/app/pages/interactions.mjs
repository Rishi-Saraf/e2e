/** Pointer gestures, drag-and-drop (pointer + HTML5), point pad, and scroll surfaces. */

export function renderInteractions() {
  const scrollItems = Array.from({ length: 24 }, (_, index) => `<li data-row="${index + 1}">Row ${index + 1}</li>`).join('\n');

  return {
    title: 'Interactions · BiDi Testbed',
    head: `
      <style>
        .hover-box {
          padding: 0.75rem 1rem;
          border: 1px dashed var(--border);
          border-radius: 8px;
          background: #f8fafc;
        }
        .context-menu {
          position: relative;
          display: inline-flex;
          gap: 0.4rem;
          padding: 0.4rem;
          border: 1px solid var(--border);
          border-radius: 8px;
          background: #fff;
        }
        .drag-grid {
          display: grid;
          grid-template-columns: 1fr 1fr;
          gap: 1rem;
        }
        .drag-zone {
          min-height: 92px;
          padding: 0.75rem;
          border: 2px dashed var(--border);
          border-radius: 8px;
          background: #f8fafc;
        }
        .drag-item {
          display: inline-block;
          padding: 0.45rem 0.85rem;
          border-radius: 6px;
          background: var(--accent);
          color: #fff;
          user-select: none;
          cursor: grab;
        }
        .point-pad {
          width: 360px;
          height: 160px;
          border: 2px solid var(--accent);
          border-radius: 8px;
          background: linear-gradient(135deg, #eff6ff, #dbeafe);
          display: flex;
          align-items: center;
          justify-content: center;
          user-select: none;
          touch-action: none;
        }
        .scroll-pane {
          width: 260px;
          height: 160px;
          overflow-y: auto;
          border: 1px solid var(--border);
          border-radius: 8px;
          padding: 0.5rem 0.75rem;
          margin: 0;
          list-style: none;
          background: #fff;
        }
        .scroll-pane li { padding: 0.35rem 0; border-bottom: 1px solid #f1f5f9; }
        .h-scroll-pane {
          width: 320px;
          overflow-x: auto;
          white-space: nowrap;
          border: 1px solid var(--border);
          border-radius: 8px;
          padding: 0.65rem;
          background: #fff;
        }
        .h-scroll-inner {
          display: inline-flex;
          gap: 1.5rem;
          width: 960px;
        }
        .covered-wrap {
          position: relative;
          display: inline-block;
        }
        .cover-shield {
          position: absolute;
          inset: 0;
          background: rgba(185, 28, 28, 0.22);
          border: 1px solid var(--danger);
          border-radius: 6px;
        }
      </style>
    `,
    body: `
      <h1>Pointer, Drag &amp; Scroll</h1>
      <p class="lead">Exercises tap, doubleTap, secondaryTap, multi-tap, modifiers, hover, longPress, pointer + HTML5 drag, point gestures, wheel, and scroll edges.</p>

      <section class="card">
        <h2>Click gestures &amp; modifiers</h2>
        <div class="row">
          <button type="button" id="gesture-btn">Gesture target</button>
          <button type="button" id="multi-tap-btn">Multi-tap target</button>
          <button type="button" id="modifier-btn">Modifier target</button>
          <button type="button" id="hold-btn">Hold target</button>
        </div>
        <div class="row">
          <output id="gesture-log" role="status" aria-label="Gesture status">idle</output>
          <output id="multi-tap-count" role="status" aria-label="Multi-tap count">0</output>
          <output id="modifier-log" role="status" aria-label="Modifier status">none</output>
          <output id="hold-log" role="status" aria-label="Hold status">0</output>
        </div>
        <div class="row">
          <div id="context-item" tabindex="0" class="hover-box">report.pdf</div>
          <div id="context-menu" role="menu" aria-label="File actions" class="context-menu" hidden>
            <button type="button" role="menuitem" id="menu-rename">Rename</button>
            <button type="button" role="menuitem" id="menu-delete">Delete</button>
          </div>
          <output id="context-status" role="status" aria-label="Context status">closed</output>
        </div>
        <div class="row">
          <div id="hover-zone" class="hover-box">Hover here</div>
          <span id="hover-tip" hidden>Tooltip visible</span>
          <div class="covered-wrap">
            <button type="button" id="covered-btn">Covered button</button>
            <div class="cover-shield" aria-label="Blocker overlay"></div>
          </div>
        </div>
      </section>

      <section class="card">
        <h2>Pointer drag &amp; HTML5 drag</h2>
        <div class="drag-grid">
          <div class="drag-zone" aria-label="Pointer source zone">
            <div id="pointer-card" class="drag-item" data-testid="pointer-card">Pointer card</div>
          </div>
          <div id="pointer-drop" class="drag-zone" aria-label="Pointer drop zone">Drop pointer card here</div>
        </div>
        <div class="row" style="margin-top: 0.5rem;">
          <output id="pointer-drag-status" role="status" aria-label="Pointer drag status">waiting</output>
        </div>
        <div class="drag-grid" style="margin-top: 0.75rem;">
          <div class="drag-zone" aria-label="HTML source zone">
            <div id="html-card" class="drag-item" draggable="true" data-testid="html-card">HTML card</div>
          </div>
          <div id="html-drop" class="drag-zone" aria-label="HTML drop zone">Drop HTML card here</div>
        </div>
        <div class="row" style="margin-top: 0.5rem;">
          <output id="html-drag-status" role="status" aria-label="HTML drag status">waiting</output>
        </div>
      </section>

      <section class="card">
        <h2>Viewport point pad</h2>
        <div id="point-pad" class="point-pad" data-testid="point-pad">Point action pad</div>
        <div class="row" style="margin-top: 0.5rem;">
          <output id="point-log" role="status" aria-label="Point pad status">none</output>
        </div>
      </section>

      <section class="card">
        <h2>Scrollable containers &amp; viewport intersection</h2>
        <div class="row">
          <ul id="scroll-pane" class="scroll-pane" aria-label="Scrollable list">
            ${scrollItems}
          </ul>
          <div>
            <div id="h-scroll-pane" class="h-scroll-pane" aria-label="Horizontal strip">
              <div class="h-scroll-inner">
                <span>Start edge</span>
                <span>Middle marker</span>
                <span id="h-end-marker">End edge</span>
              </div>
            </div>
            <div class="row" style="margin-top: 0.5rem;">
              <output id="scroll-pos" role="status" aria-label="Scroll position">0</output>
            </div>
          </div>
        </div>
      </section>

      <section class="card" style="margin-top: 720px;">
        <h2 id="offscreen-heading">Offscreen section</h2>
        <p id="offscreen-footnote">Reached bottom footnote</p>
      </section>

      <script>
        const gestureLog = document.getElementById('gesture-log');
        const gestureBtn = document.getElementById('gesture-btn');
        gestureBtn.addEventListener('click', (event) => {
          if (event.detail === 1) gestureLog.textContent = 'tapped';
        });
        gestureBtn.addEventListener('dblclick', () => {
          gestureLog.textContent = 'double-tapped';
        });

        let multiCount = 0;
        document.getElementById('multi-tap-btn').addEventListener('click', () => {
          multiCount += 1;
          document.getElementById('multi-tap-count').textContent = String(multiCount);
        });

        document.getElementById('modifier-btn').addEventListener('click', (event) => {
          const mods = [];
          if (event.shiftKey) mods.push('Shift');
          if (event.ctrlKey) mods.push('Control');
          if (event.altKey) mods.push('Alt');
          if (event.metaKey) mods.push('Meta');
          document.getElementById('modifier-log').textContent = mods.length > 0 ? mods.join('+') : 'plain';
        });

        let downAt = 0;
        const holdBtn = document.getElementById('hold-btn');
        holdBtn.addEventListener('pointerdown', () => { downAt = performance.now(); });
        holdBtn.addEventListener('pointerup', () => {
          const held = Math.round(performance.now() - downAt);
          document.getElementById('hold-log').textContent = held >= 400 ? 'long-pressed' : 'short:' + held;
        });

        const contextMenu = document.getElementById('context-menu');
        const contextStatus = document.getElementById('context-status');
        document.getElementById('context-item').addEventListener('contextmenu', (event) => {
          event.preventDefault();
          contextMenu.hidden = false;
          contextStatus.textContent = 'menu open';
        });
        document.getElementById('menu-rename').addEventListener('click', () => {
          contextMenu.hidden = true;
          contextStatus.textContent = 'renamed';
        });
        document.getElementById('menu-delete').addEventListener('click', () => {
          contextMenu.hidden = true;
          contextStatus.textContent = 'deleted';
        });

        const hoverZone = document.getElementById('hover-zone');
        const hoverTip = document.getElementById('hover-tip');
        hoverZone.addEventListener('pointerenter', () => { hoverTip.hidden = false; });
        hoverZone.addEventListener('pointerleave', () => { hoverTip.hidden = true; });

        // Pointer-driven drag
        let draggingPointer = false;
        const pointerCard = document.getElementById('pointer-card');
        const pointerDrop = document.getElementById('pointer-drop');
        const pointerStatus = document.getElementById('pointer-drag-status');
        pointerCard.addEventListener('pointerdown', (event) => {
          draggingPointer = true;
          pointerStatus.textContent = 'dragging';
          event.preventDefault();
        });
        window.addEventListener('pointerup', (event) => {
          if (!draggingPointer) return;
          draggingPointer = false;
          const rect = pointerDrop.getBoundingClientRect();
          const inside = event.clientX >= rect.left && event.clientX <= rect.right && event.clientY >= rect.top && event.clientY <= rect.bottom;
          if (inside) {
            pointerDrop.appendChild(pointerCard);
            pointerStatus.textContent = 'dropped';
          } else {
            pointerStatus.textContent = 'cancelled';
          }
        });

        // HTML5 draggable drag
        const htmlCard = document.getElementById('html-card');
        const htmlDrop = document.getElementById('html-drop');
        const htmlStatus = document.getElementById('html-drag-status');
        htmlCard.addEventListener('dragstart', (event) => {
          event.dataTransfer?.setData('text/plain', 'html-card');
          htmlStatus.textContent = 'dragging';
        });
        htmlDrop.addEventListener('dragover', (event) => {
          event.preventDefault();
        });
        htmlDrop.addEventListener('drop', (event) => {
          event.preventDefault();
          htmlDrop.appendChild(htmlCard);
          htmlStatus.textContent = 'dropped:' + (event.dataTransfer?.getData('text/plain') ?? '');
        });

        // Point action pad
        const pointPad = document.getElementById('point-pad');
        const pointLog = document.getElementById('point-log');
        let swipeStart = null;
        let justDragged = false;
        pointPad.addEventListener('click', (event) => {
          if (justDragged) {
            justDragged = false;
            return;
          }
          if (event.detail === 1) pointLog.textContent = 'tap';
        });
        pointPad.addEventListener('dblclick', () => {
          pointLog.textContent = 'doubleTap';
        });
        pointPad.addEventListener('pointerdown', (event) => {
          justDragged = false;
          swipeStart = { x: event.clientX, y: event.clientY };
        });
        pointPad.addEventListener('pointerup', (event) => {
          if (!swipeStart) return;
          const dx = Math.round(event.clientX - swipeStart.x);
          const dy = Math.round(event.clientY - swipeStart.y);
          swipeStart = null;
          if (Math.hypot(dx, dy) >= 40) {
            justDragged = true;
            pointLog.textContent = 'dragged:' + (dx > 0 ? 'right' : 'left');
          }
        });

        // Scroll pane listener
        const scrollPane = document.getElementById('scroll-pane');
        const scrollPos = document.getElementById('scroll-pos');
        scrollPane.addEventListener('scroll', () => {
          scrollPos.textContent = String(Math.round(scrollPane.scrollTop));
        });
      </script>
    `,
  };
}
