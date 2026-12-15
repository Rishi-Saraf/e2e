/** Real-world SPA & overlay patterns: native modal <dialog>, sticky chrome, async flows, combobox, menus, animations, SVG/transforms. */

export function renderAppPatterns() {
  return {
    title: 'App Patterns · BiDi Testbed',
    head: `
      <style>
        .sticky-bar {
          position: sticky;
          top: 0;
          z-index: 40;
          background: #1e293b;
          color: #f8fafc;
          padding: 0.9rem 1rem;
          border-radius: 8px;
          margin-bottom: 1rem;
          height: 56px;
          display: flex;
          align-items: center;
          justify-content: space-between;
        }
        dialog::backdrop {
          background: rgba(15, 23, 42, 0.5);
        }
        dialog {
          border: 1px solid #cbd5e1;
          border-radius: 10px;
          padding: 1.25rem;
          max-width: 420px;
          width: 90%;
        }
        .drawer-stage {
          position: relative;
          overflow: hidden;
          height: 90px;
          border: 1px solid #cbd5e1;
          border-radius: 8px;
          padding: 0.5rem;
          margin-top: 0.5rem;
        }
        .drawer-panel {
          position: absolute;
          top: 16px;
          left: -260px;
          width: 240px;
          padding: 0.5rem;
          background: #eff6ff;
          border: 1px solid #93c5fd;
          border-radius: 6px;
          transition: left 180ms linear;
        }
        .drawer-panel.open {
          left: 16px;
        }
        .dropdown-wrap {
          position: relative;
          display: inline-block;
        }
        .dropdown-menu {
          position: absolute;
          top: 100%;
          left: 0;
          z-index: 20;
          min-width: 180px;
          background: #ffffff;
          border: 1px solid #cbd5e1;
          border-radius: 8px;
          padding: 0.35rem;
          box-shadow: 0 8px 20px rgba(15, 23, 42, 0.12);
          display: flex;
          flex-direction: column;
          gap: 0.25rem;
        }
        .dropdown-menu[hidden] {
          display: none;
        }
        .combobox-wrap {
          position: relative;
          max-width: 320px;
        }
        .combobox-list {
          list-style: none;
          margin: 0.25rem 0 0;
          padding: 0.25rem;
          border: 1px solid #cbd5e1;
          border-radius: 8px;
          background: #ffffff;
        }
        .combobox-list[hidden] {
          display: none;
        }
        .combobox-list [role="option"] {
          padding: 0.35rem 0.5rem;
          border-radius: 4px;
          cursor: pointer;
        }
        .combobox-list [role="option"][aria-selected="true"] {
          background: #dbeafe;
          font-weight: 600;
        }
        .scaled-box {
          display: inline-block;
          transform: scale(0.85) translateX(24px);
          transform-origin: top left;
        }
        .wrapped-link-box {
          width: 145px;
          line-height: 1.8;
          border: 1px dashed #cbd5e1;
          padding: 0.5rem;
        }
        .sticky-list-item {
          padding: 0.65rem 0.75rem;
          border: 1px solid #e2e8f0;
          border-radius: 6px;
          margin-bottom: 0.5rem;
          display: flex;
          align-items: center;
          justify-content: space-between;
        }
      </style>
    `,
    body: `
      <div class="sticky-bar" id="sticky-header" data-testid="sticky-header">
        <strong>App Sticky Header</strong>
        <output id="sticky-status" role="status" aria-label="Sticky action status">idle</output>
      </div>

      <h1>Real-World App Patterns</h1>

      <section class="panel" id="modal-section">
        <h2>Native Modal Dialog (showModal &amp; Stacked Modals)</h2>
        <div class="row">
          <button type="button" id="open-modal-btn">Open modal</button>
          <label>Background note <input id="bg-input" type="text" value="initial" /></label>
          <label>Background select
            <select id="bg-select">
              <option value="one">One</option>
              <option value="two">Two</option>
            </select>
          </label>
          <button type="button" id="bg-action-btn">Background action</button>
        </div>
        <output id="modal-status" role="status" aria-label="Modal status">closed</output>
        <output id="bg-action-status" role="status" aria-label="Background action status">untouched</output>

        <dialog id="primary-modal" aria-label="Primary modal">
          <h3>Primary Modal</h3>
          <label>Modal name <input id="modal-input" type="text" /></label>
          <div class="row" style="margin-top: 0.75rem;">
            <button type="button" id="modal-save-btn">Save modal</button>
            <button type="button" id="open-nested-modal-btn">Open confirmation</button>
            <button type="button" id="close-modal-btn">Close modal</button>
          </div>
        </dialog>

        <dialog id="stacked-modal" aria-label="Confirmation modal">
          <h3>Confirm Action</h3>
          <p>Are you sure?</p>
          <div class="row">
            <button type="button" id="confirm-yes-btn">Confirm yes</button>
            <button type="button" id="confirm-cancel-btn">Cancel confirmation</button>
          </div>
        </dialog>
      </section>

      <section class="panel" id="async-section">
        <h2>Async Loading, Re-renders &amp; Optimistic Checkboxes</h2>
        <div class="row">
          <button type="button" id="load-skeleton-btn">Load feed</button>
          <output id="feed-status" role="status" aria-label="Feed status">idle</output>
        </div>
        <div id="feed-container" style="margin-top: 0.5rem;"></div>

        <hr />
        <div class="row">
          <button type="button" id="start-rerender-btn">Start re-render storm</button>
          <div id="rerender-slot">
            <button type="button" id="rerender-target">Stable target</button>
          </div>
          <output id="rerender-status" role="status" aria-label="Re-render status">0</output>
        </div>

        <hr />
        <div class="row">
          <div id="todo-active-row">
            <label><input type="checkbox" id="optimistic-todo" /> Complete and archive task</label>
          </div>
          <output id="todo-status" role="status" aria-label="Todo archive status">active</output>
        </div>
        <div class="row" style="margin-top: 0.5rem;">
          <div id="todo-reject-row">
            <label><input type="checkbox" id="rejected-todo" /> Rejected detached task</label>
          </div>
          <output id="rejected-todo-status" role="status" aria-label="Rejected todo status">pending</output>
        </div>
      </section>

      <section class="panel" id="drawer-section">
        <h2>Animated Slide-in Drawer (stableBox)</h2>
        <button type="button" id="toggle-drawer-btn">Open drawer</button>
        <output id="drawer-status" role="status" aria-label="Drawer status">idle</output>
        <div class="drawer-stage">
          <div id="drawer-panel" class="drawer-panel">
            <button type="button" id="drawer-action-btn">Drawer action</button>
          </div>
        </div>
      </section>

      <section class="panel" id="combobox-section">
        <h2>ARIA Combobox &amp; Dropdown Menu</h2>
        <div class="row" style="align-items: flex-start;">
          <div class="combobox-wrap">
            <label for="city-combo">City search</label>
            <input
              id="city-combo"
              type="text"
              role="combobox"
              aria-autocomplete="list"
              aria-expanded="false"
              aria-controls="city-listbox"
              autocomplete="off"
            />
            <ul id="city-listbox" role="listbox" aria-label="Cities" class="combobox-list" hidden></ul>
            <output id="city-status" role="status" aria-label="Selected city">none</output>
          </div>

          <div class="dropdown-wrap">
            <button type="button" id="dropdown-trigger" aria-haspopup="menu" aria-expanded="false">More options</button>
            <div id="dropdown-menu" role="menu" aria-label="More options menu" class="dropdown-menu" hidden>
              <button type="button" role="menuitem" data-action="duplicate">Duplicate item</button>
              <button type="button" role="menuitem" data-action="archive">Archive item</button>
            </div>
          </div>
          <button type="button" id="outside-click-target">Outside area</button>
          <output id="dropdown-status" role="status" aria-label="Dropdown status">closed</output>
        </div>
      </section>

      <section class="panel" id="svg-transform-section">
        <h2>SVG Targets, CSS Transform &amp; Wrapped Inline Link</h2>
        <div class="row">
          <button type="button" id="svg-icon-btn" aria-label="Star item">
            <svg width="20" height="20" viewBox="0 0 20 20" style="pointer-events: none;" aria-hidden="true">
              <path d="M10 1 L12.5 7 L19 7.5 L14 12 L15.5 18.5 L10 15 L4.5 18.5 L6 12 L1 7.5 L7.5 7 Z" fill="#f59e0b" />
            </svg>
            <span style="pointer-events: none;">Star</span>
          </button>

          <svg width="120" height="60" viewBox="0 0 120 60" aria-label="Revenue chart">
            <rect id="chart-bar-q1" role="button" tabindex="0" aria-label="Q1 bar" x="10" y="10" width="40" height="45" fill="#2563eb" style="cursor: pointer;" />
            <rect id="chart-bar-q2" role="button" tabindex="0" aria-label="Q2 bar" x="65" y="20" width="40" height="35" fill="#10b981" style="cursor: pointer;" />
          </svg>

          <div class="scaled-box">
            <button type="button" id="scaled-btn">Scaled button</button>
          </div>

          <div class="wrapped-link-box">
            Prefix text <a href="#wrapped-clicked" id="wrapped-link">multi word wrapped inline link</a> end.
          </div>
        </div>
        <output id="svg-status" role="status" aria-label="SVG and transform status">idle</output>
      </section>

      <section class="panel" id="sticky-list-section">
        <h2>Sticky Header Occlusion List</h2>
        <div id="sticky-list"></div>
      </section>

      <script>
        // --- Modal & Stacked Modal ---
        const primaryModal = document.getElementById('primary-modal');
        const stackedModal = document.getElementById('stacked-modal');
        const modalStatus = document.getElementById('modal-status');
        document.getElementById('open-modal-btn').addEventListener('click', () => {
          primaryModal.showModal();
          modalStatus.textContent = 'primary-open';
        });
        document.getElementById('modal-save-btn').addEventListener('click', () => {
          modalStatus.textContent = 'saved:' + document.getElementById('modal-input').value;
        });
        document.getElementById('open-nested-modal-btn').addEventListener('click', () => {
          stackedModal.showModal();
          modalStatus.textContent = 'stacked-open';
        });
        document.getElementById('confirm-yes-btn').addEventListener('click', () => {
          stackedModal.close();
          modalStatus.textContent = 'confirmed';
        });
        document.getElementById('confirm-cancel-btn').addEventListener('click', () => {
          stackedModal.close();
          modalStatus.textContent = 'primary-open';
        });
        document.getElementById('close-modal-btn').addEventListener('click', () => {
          primaryModal.close();
          modalStatus.textContent = 'closed';
        });
        stackedModal.addEventListener('close', () => {
          if (modalStatus.textContent === 'stacked-open') modalStatus.textContent = 'primary-open';
        });
        primaryModal.addEventListener('close', () => {
          if (!stackedModal.open && modalStatus.textContent === 'primary-open') modalStatus.textContent = 'closed';
        });
        document.getElementById('bg-action-btn').addEventListener('click', () => {
          document.getElementById('bg-action-status').textContent = 'clicked';
        });

        // --- Async Skeleton Feed ---
        let feedTimer = null;
        document.getElementById('load-skeleton-btn').addEventListener('click', () => {
          clearTimeout(feedTimer);
          const container = document.getElementById('feed-container');
          container.innerHTML = '<div role="progressbar" aria-label="Loading feed">Loading...</div>';
          document.getElementById('feed-status').textContent = 'loading';
          feedTimer = setTimeout(() => {
            container.innerHTML = '<article><h3>Loaded Item</h3><button type="button" id="feed-item-btn">Open feed item</button></article>';
            document.getElementById('feed-status').textContent = 'loaded';
            document.getElementById('feed-item-btn').addEventListener('click', () => {
              document.getElementById('feed-status').textContent = 'opened-item';
            });
          }, 180);
        });

        // --- Re-render storm (replaces button node across two reads so tap() must retry NODE_STALE even with tracing on) ---
        let rerenderCount = 0;
        let rerenderReplaced = 0;
        const bindRerenderBtn = () => {
          const btn = document.getElementById('rerender-target');
          if (!btn) return;
          btn.addEventListener('click', () => {
            rerenderCount += 1;
            document.getElementById('rerender-status').textContent = String(rerenderCount) + ':' + String(rerenderReplaced);
          });
        };
        bindRerenderBtn();
        const armRerender = (remaining) => {
          if (remaining <= 0) return;
          const slot = document.getElementById('rerender-slot');
          const current = document.getElementById('rerender-target');
          if (!current) return;
          const origRect = current.getBoundingClientRect.bind(current);
          let armed = true;
          current.getBoundingClientRect = () => {
            if (armed) {
              armed = false;
              // Replace right after the read completes so a traced post-tap read cannot consume the only swap before tap() locates.
              queueMicrotask(() => {
                slot.innerHTML = '<button type="button" id="rerender-target">Stable target</button>';
                rerenderReplaced += 1;
                bindRerenderBtn();
                armRerender(remaining - 1);
              });
            }
            return origRect();
          };
        };
        document.getElementById('start-rerender-btn').addEventListener('click', () => {
          armRerender(2);
        });

        // --- Optimistic checkbox removing its row ---
        document.getElementById('optimistic-todo').addEventListener('change', (e) => {
          if (e.target.checked) {
            document.getElementById('todo-active-row').remove();
            document.getElementById('todo-status').textContent = 'archived';
          }
        });
        document.getElementById('rejected-todo').addEventListener('click', (e) => {
          e.preventDefault();
          // Keep a strong reference so GC cannot clear the WeakRef before BiDi's post-click checked probe.
          window.__detachedRejectedTodo = e.currentTarget;
          document.getElementById('todo-reject-row').remove();
          document.getElementById('rejected-todo-status').textContent = 'removed-unchecked';
        });

        // --- Animated Drawer ---
        document.getElementById('toggle-drawer-btn').addEventListener('click', () => {
          document.getElementById('drawer-panel').classList.add('open');
        });
        document.getElementById('drawer-action-btn').addEventListener('click', () => {
          document.getElementById('drawer-status').textContent = 'drawer-clicked';
        });

        // --- ARIA Combobox ---
        const CITIES = ['Seoul', 'San Francisco', 'Seattle', 'Singapore', 'Sydney'];
        const comboInput = document.getElementById('city-combo');
        const comboList = document.getElementById('city-listbox');
        const cityStatus = document.getElementById('city-status');
        let activeIdx = -1;
        let filteredCities = [];
        let comboTimer = null;

        const renderOptions = () => {
          comboList.innerHTML = '';
          if (filteredCities.length === 0) {
            comboList.hidden = true;
            comboInput.setAttribute('aria-expanded', 'false');
            return;
          }
          filteredCities.forEach((city, idx) => {
            const li = document.createElement('li');
            li.setAttribute('role', 'option');
            li.setAttribute('aria-selected', idx === activeIdx ? 'true' : 'false');
            li.textContent = city;
            li.addEventListener('mousedown', (e) => e.preventDefault());
            li.addEventListener('click', () => selectCity(city));
            comboList.appendChild(li);
          });
          comboList.hidden = false;
          comboInput.setAttribute('aria-expanded', 'true');
        };
        const selectCity = (city) => {
          comboInput.value = city;
          cityStatus.textContent = 'selected:' + city;
          filteredCities = [];
          activeIdx = -1;
          renderOptions();
        };
        comboInput.addEventListener('input', () => {
          clearTimeout(comboTimer);
          filteredCities = [];
          activeIdx = -1;
          renderOptions();
          const q = comboInput.value.trim().toLowerCase();
          comboTimer = setTimeout(() => {
            filteredCities = q ? CITIES.filter((c) => c.toLowerCase().includes(q)) : [];
            activeIdx = filteredCities.length > 0 ? 0 : -1;
            renderOptions();
          }, 80);
        });
        comboInput.addEventListener('keydown', (e) => {
          if (e.key === 'Escape') {
            clearTimeout(comboTimer);
            filteredCities = [];
            activeIdx = -1;
            renderOptions();
            return;
          }
          if (filteredCities.length === 0) return;
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            activeIdx = (activeIdx + 1) % filteredCities.length;
            renderOptions();
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            activeIdx = (activeIdx - 1 + filteredCities.length) % filteredCities.length;
            renderOptions();
          } else if (e.key === 'Enter' && activeIdx >= 0) {
            e.preventDefault();
            selectCity(filteredCities[activeIdx]);
          }
        });

        // --- Dropdown with outside click & Escape ---
        const ddTrigger = document.getElementById('dropdown-trigger');
        const ddMenu = document.getElementById('dropdown-menu');
        const ddStatus = document.getElementById('dropdown-status');
        const closeDropdown = (reason) => {
          if (ddMenu.hidden) return;
          ddMenu.hidden = true;
          ddTrigger.setAttribute('aria-expanded', 'false');
          if (reason) ddStatus.textContent = reason;
        };
        ddTrigger.addEventListener('click', (e) => {
          e.stopPropagation();
          const next = ddMenu.hidden;
          ddMenu.hidden = !next;
          ddTrigger.setAttribute('aria-expanded', String(next));
          ddStatus.textContent = next ? 'open' : 'closed';
        });
        ddMenu.addEventListener('click', (e) => {
          const item = e.target.closest('[role="menuitem"]');
          if (!item) return;
          closeDropdown('picked:' + item.dataset.action);
        });
        document.addEventListener('click', (e) => {
          if (!ddMenu.hidden && !ddMenu.contains(e.target) && e.target !== ddTrigger) {
            closeDropdown('dismissed-outside');
          }
        });
        document.addEventListener('keydown', (e) => {
          if (e.key === 'Escape' && !ddMenu.hidden) closeDropdown('dismissed-escape');
        });

        // --- SVG, Transform & Wrapped Link ---
        const svgStatus = document.getElementById('svg-status');
        document.getElementById('svg-icon-btn').addEventListener('click', () => { svgStatus.textContent = 'svg-btn'; });
        document.getElementById('chart-bar-q1').addEventListener('click', () => { svgStatus.textContent = 'bar-q1'; });
        document.getElementById('chart-bar-q2').addEventListener('click', () => { svgStatus.textContent = 'bar-q2'; });
        document.getElementById('scaled-btn').addEventListener('click', () => { svgStatus.textContent = 'scaled-clicked'; });
        document.getElementById('wrapped-link').addEventListener('click', (e) => {
          e.preventDefault();
          svgStatus.textContent = 'wrapped-link-clicked';
        });

        // --- Sticky Header Occlusion List ---
        const list = document.getElementById('sticky-list');
        for (let i = 1; i <= 30; i += 1) {
          const row = document.createElement('div');
          row.className = 'sticky-list-item';
          row.innerHTML = '<span>List row ' + i + '</span><button type="button" id="sticky-item-' + i + '">Select row ' + i + '</button>';
          row.querySelector('button').addEventListener('click', () => {
            document.getElementById('sticky-status').textContent = 'row-' + i;
          });
          list.appendChild(row);
        }
      </script>
    `,
  };
}
