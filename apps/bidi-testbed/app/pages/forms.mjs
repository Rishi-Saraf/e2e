/** Real-world HTML5 forms: special input types, multiline/rich text, Unicode, hidden checkboxes, optgroups, fieldset disabled, validation, file uploads. */

export function renderForms() {
  return {
    title: 'Advanced Forms · BiDi Testbed',
    head: `
      <style>
        .sr-only {
          position: absolute;
          width: 1px;
          height: 1px;
          padding: 0;
          margin: -1px;
          overflow: hidden;
          clip: rect(0, 0, 0, 0);
          white-space: nowrap;
          border: 0;
        }
        .hidden-cb {
          display: none;
        }
        .styled-toggle {
          display: inline-flex;
          align-items: center;
          gap: 0.4rem;
          padding: 0.35rem 0.65rem;
          border: 1px solid #94a3b8;
          border-radius: 6px;
          cursor: pointer;
          user-select: none;
        }
        .peer-cb:checked + .styled-toggle,
        .hidden-cb:checked + .styled-toggle {
          background: #dbeafe;
          border-color: #2563eb;
        }
        .rich-editor {
          min-height: 4rem;
          padding: 0.5rem 0.75rem;
          border: 1px solid #cbd5e1;
          border-radius: 8px;
          background: #ffffff;
        }
        .file-label-btn {
          display: inline-block;
          padding: 0.45rem 0.85rem;
          border: 1px solid #2563eb;
          background: #2563eb;
          color: #ffffff;
          border-radius: 6px;
          cursor: pointer;
          font-size: 0.9rem;
        }
      </style>
    `,
    body: `
      <h1>Advanced Forms &amp; Input Edge Cases</h1>

      <section class="panel" id="special-inputs-section">
        <h2>Special HTML5 Input Types</h2>
        <div class="row">
          <label>Quantity <input id="num-input" type="number" value="99" step="any" /></label>
          <label>Start date <input id="date-input" type="date" /></label>
          <label>Alarm time <input id="time-input" type="time" /></label>
          <label>Meeting datetime <input id="dt-input" type="datetime-local" /></label>
          <label>Accent color <input id="color-input" type="color" value="#000000" /></label>
          <label>Volume <input id="range-input" type="range" min="0" max="100" value="25" /></label>
        </div>
        <output id="special-events" role="status" aria-label="Special input events">none</output>
      </section>

      <section class="panel" id="text-unicode-section">
        <h2>Multiline Textarea, Rich Contenteditable &amp; Unicode</h2>
        <div class="row" style="align-items: flex-start;">
          <label style="flex: 1;">Multiline bio
            <textarea id="multiline-bio" rows="3"></textarea>
          </label>
          <label style="flex: 1;">Unicode field
            <input id="unicode-input" type="text" />
          </label>
        </div>
        <div style="margin-top: 0.75rem;">
          <div id="rich-editor" class="rich-editor" contenteditable="true" role="textbox" aria-multiline="true" aria-label="Rich editor">
            <p>First paragraph</p>
            <p>Second <b>bold</b> paragraph</p>
          </div>
          <output id="rich-status" role="status" aria-label="Rich editor length">0</output>
        </div>
      </section>

      <section class="panel" id="hidden-check-section">
        <h2>Visually Hidden Checkboxes &amp; Indeterminate ARIA</h2>
        <div class="row">
          <span>
            <input type="checkbox" id="cb-display-none" class="hidden-cb" />
            <label for="cb-display-none" class="styled-toggle">Display-none toggle</label>
          </span>

          <span>
            <input type="checkbox" id="cb-sr-sibling" class="sr-only peer-cb" />
            <label for="cb-sr-sibling" class="styled-toggle">SR-only sibling toggle</label>
          </span>

          <label class="styled-toggle">
            <input type="checkbox" id="cb-sr-wrapped" class="sr-only" />
            <span>SR-only wrapped toggle</span>
          </label>

          <div id="mixed-cb" role="checkbox" tabindex="0" aria-checked="mixed" aria-label="Select all items" class="styled-toggle">
            Select all (mixed)
          </div>
        </div>
        <output id="hidden-cb-status" role="status" aria-label="Hidden checkboxes status">0,0,0,mixed</output>
      </section>

      <section class="panel" id="select-fieldset-section">
        <h2>Select Optgroups, Async Options &amp; Disabled Fieldset</h2>
        <div class="row">
          <label>Region
            <select id="optgroup-select">
              <optgroup label="Americas">
                <option value="us" label="US">United States of America</option>
                <option value="ca">Canada</option>
              </optgroup>
              <optgroup label="Restricted" disabled>
                <option value="mars">Mars Colony</option>
              </optgroup>
            </select>
          </label>

          <label>Async choices
            <select id="async-select">
              <option value="loading">Loading...</option>
            </select>
          </label>
          <button type="button" id="load-options-btn">Load options</button>
        </div>

        <fieldset id="disabled-fieldset" disabled style="margin-top: 0.75rem; border: 1px solid #cbd5e1; border-radius: 6px; padding: 0.75rem;">
          <legend>Locked billing section</legend>
          <div class="row">
            <label>Locked input <input id="fieldset-input" type="text" value="locked" /></label>
            <button type="button" id="fieldset-btn">Locked button</button>
            <a href="#fieldset-help" id="fieldset-link">Billing help link</a>
          </div>
        </fieldset>

        <div aria-disabled="true" style="margin-top: 0.75rem;">
          <button type="button" id="aria-disabled-inherited">Inherited disabled</button>
          <span aria-disabled="false">
            <button type="button" id="aria-disabled-override">Re-enabled child</button>
          </span>
        </div>
        <output id="fieldset-status" role="status" aria-label="Fieldset status">idle</output>
      </section>

      <section class="panel" id="validation-section">
        <h2>Enter Submit &amp; HTML5 Native Validation</h2>
        <form id="signup-form">
          <div class="row">
            <label>Work email <input id="work-email" name="email" type="email" required /></label>
            <label>Invite code <input id="invite-code" name="code" type="text" required minlength="4" pattern="[A-Z0-9]+" /></label>
            <button type="submit" id="signup-submit">Create account</button>
          </div>
        </form>
        <output id="signup-status" role="status" aria-label="Signup status">idle</output>
      </section>

      <section class="panel" id="file-edge-section">
        <h2>File Upload Edge Cases</h2>
        <div class="row">
          <input type="file" id="label-file-input" style="display: none;" />
          <label for="label-file-input" class="file-label-btn">Upload via label</label>
          <output id="label-file-status" role="status" aria-label="Label file status">empty</output>
        </div>
        <div class="row" style="margin-top: 0.5rem;">
          <input type="file" id="chooser-clear-input" style="display: none;" />
          <button type="button" id="chooser-clear-btn">Pick via button</button>
          <output id="chooser-clear-status" role="status" aria-label="Chooser file status">empty</output>
          <output id="chooser-change-count" role="status" aria-label="Chooser change count">0</output>
        </div>
        <div id="shadow-file-host" style="margin-top: 0.5rem;"></div>
      </section>

      <script>
        // --- Special inputs ---
        const specialEvents = document.getElementById('special-events');
        const logSpecial = (id, kind) => {
          const el = document.getElementById(id);
          specialEvents.textContent = id + ':' + kind + ':' + el.value;
        };
        for (const id of ['num-input', 'date-input', 'time-input', 'dt-input', 'color-input', 'range-input']) {
          const el = document.getElementById(id);
          el.addEventListener('change', () => logSpecial(id, 'change'));
        }

        // --- Rich editor ---
        const richEditor = document.getElementById('rich-editor');
        const richStatus = document.getElementById('rich-status');
        const syncRich = () => {
          richStatus.textContent = String((richEditor.textContent || '').trim().length);
        };
        syncRich();
        richEditor.addEventListener('input', syncRich);

        // --- Hidden checkboxes ---
        const cb1 = document.getElementById('cb-display-none');
        const cb2 = document.getElementById('cb-sr-sibling');
        const cb3 = document.getElementById('cb-sr-wrapped');
        const mixed = document.getElementById('mixed-cb');
        const syncHiddenCb = () => {
          document.getElementById('hidden-cb-status').textContent = [
            cb1.checked ? '1' : '0',
            cb2.checked ? '1' : '0',
            cb3.checked ? '1' : '0',
            mixed.getAttribute('aria-checked'),
          ].join(',');
        };
        for (const el of [cb1, cb2, cb3]) el.addEventListener('change', syncHiddenCb);
        mixed.addEventListener('click', () => {
          const cur = mixed.getAttribute('aria-checked');
          mixed.setAttribute('aria-checked', cur === 'true' ? 'false' : 'true');
          syncHiddenCb();
        });

        // --- Async select options & fieldset ---
        document.getElementById('load-options-btn').addEventListener('click', () => {
          setTimeout(() => {
            const sel = document.getElementById('async-select');
            sel.innerHTML = '<option value="alpha">Alpha Plan</option><option value="pro">Pro Plan</option>';
          }, 180);
        });
        document.getElementById('fieldset-link').addEventListener('click', (e) => {
          e.preventDefault();
          document.getElementById('fieldset-status').textContent = 'link-clicked';
        });
        document.getElementById('aria-disabled-override').addEventListener('click', () => {
          document.getElementById('fieldset-status').textContent = 'override-clicked';
        });

        // --- Signup form ---
        document.getElementById('signup-form').addEventListener('submit', (e) => {
          e.preventDefault();
          const email = document.getElementById('work-email').value;
          const code = document.getElementById('invite-code').value;
          document.getElementById('signup-status').textContent = 'submitted:' + email + ':' + code;
        });

        // --- File uploads ---
        const labelFileInput = document.getElementById('label-file-input');
        labelFileInput.addEventListener('change', () => {
          const names = [...(labelFileInput.files || [])].map((f) => f.name).join(',');
          document.getElementById('label-file-status').textContent = names || 'empty';
        });
        let chooserChanges = 0;
        const chooserInput = document.getElementById('chooser-clear-input');
        document.getElementById('chooser-clear-btn').addEventListener('click', () => chooserInput.click());
        chooserInput.addEventListener('change', () => {
          chooserChanges += 1;
          const names = [...(chooserInput.files || [])].map((f) => f.name).join(',');
          document.getElementById('chooser-clear-status').textContent = names || 'empty';
          document.getElementById('chooser-change-count').textContent = String(chooserChanges);
        });

        // Open Shadow DOM file input
        const shadowFileHost = document.getElementById('shadow-file-host');
        const sfRoot = shadowFileHost.attachShadow({ mode: 'open' });
        sfRoot.innerHTML = '<label>Shadow file <input id="sf-input" type="file" /></label> <output id="sf-status" role="status" aria-label="Shadow file status">empty</output>';
        const sfInput = sfRoot.getElementById('sf-input');
        sfInput.addEventListener('change', () => {
          const names = [...(sfInput.files || [])].map((f) => f.name).join(',');
          sfRoot.getElementById('sf-status').textContent = names || 'empty';
        });
      </script>
    `,
  };
}
