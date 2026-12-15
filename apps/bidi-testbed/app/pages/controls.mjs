/** Forms, controls, locators, ARIA states, and file upload surface. */

export function renderControls() {
  return {
    title: 'Controls · BiDi Testbed',
    body: `
      <h1>Forms, Controls &amp; Files</h1>
      <p class="lead">Covers text fields, secrets, checkboxes, switches, radios, selects, ARIA states, focus/blur, locators, and <code>setInputFiles</code>.</p>

      <section class="card">
        <h2>Text inputs &amp; focus</h2>
        <div class="row">
          <label>Display name <input id="display-name" type="text" placeholder="Enter display name" /></label>
          <label>API key <input id="api-key" type="password" placeholder="Secret token" /></label>
        </div>
        <div class="row">
          <label>Bio <textarea id="bio" rows="2" cols="32" placeholder="Write a short bio"></textarea></label>
        </div>
        <div class="row">
          <label>Read-only code <input id="readonly-code" type="text" value="FIXED-100" readonly /></label>
          <output id="focus-state" role="status" aria-label="Focus state">none</output>
        </div>
      </section>

      <section class="card">
        <h2>Checkboxes, switch &amp; radios</h2>
        <div class="row">
          <label><input type="checkbox" id="agree-terms" /> Agree to terms</label>
          <label><input type="checkbox" id="delayed-opt-in" /> Delayed opt-in</label>
          <button type="button" id="dark-switch" role="switch" aria-checked="false">Dark mode</button>
        </div>
        <fieldset>
          <legend>Plan size</legend>
          <label><input type="radio" name="plan" value="small" /> Small</label>
          <label><input type="radio" name="plan" value="medium" /> Medium</label>
          <label><input type="radio" name="plan" value="large" /> Large</label>
        </fieldset>
      </section>

      <section class="card">
        <h2>Select controls</h2>
        <div class="row">
          <label>Color
            <select id="color-select">
              <option value="red">Red</option>
              <option value="green" selected>Green</option>
              <option value="blue">Blue</option>
            </select>
          </label>
          <label>Fruit (no value attr)
            <select id="fruit-select">
              <option>Apple</option>
              <option>Mango</option>
              <option>Pear</option>
            </select>
          </label>
          <label>Tags (multiple)
            <select id="tags-select" multiple size="3">
              <option value="web">Web</option>
              <option value="bidi">BiDi</option>
              <option value="firefox">Firefox</option>
            </select>
          </label>
        </div>
      </section>

      <section class="card">
        <h2>Delayed enable, disclosure, tabs &amp; inert</h2>
        <div class="row">
          <button type="button" id="prepare-publish">Prepare publish</button>
          <button type="button" id="publish-btn" disabled>Publish</button>
          <button type="button" id="details-toggle" aria-expanded="false" aria-controls="details-panel">Details</button>
        </div>
        <p id="details-panel" hidden>Hidden disclosure details revealed.</p>
        <div role="tablist" aria-label="Sections" class="row">
          <button type="button" role="tab" aria-selected="true" id="tab-overview">Overview</button>
          <button type="button" role="tab" aria-selected="false" id="tab-settings">Settings</button>
        </div>
        <output id="tab-output" role="status" aria-label="Active tab">Overview</output>
        <div inert class="row" style="margin-top: 0.5rem;">
          <label>Inert select
            <select id="inert-select">
              <option value="one">One</option>
              <option value="two">Two</option>
            </select>
          </label>
        </div>
      </section>

      <section class="card">
        <h2>Locator filters &amp; visibility</h2>
        <div data-testid="banner" hidden>Hidden banner</div>
        <div data-testid="banner">Visible banner</div>
        <ul aria-label="Tickets">
          <li><span>Ticket A</span> <em>urgent</em> <button type="button">Claim A</button></li>
          <li><span>Ticket B</span> <em>normal</em> <button type="button">Claim B</button></li>
          <li><span>Ticket C</span> <em>urgent</em></li>
        </ul>
      </section>

      <section class="card">
        <h2>File uploads</h2>
        <div class="row">
          <label>Single attachment <input id="single-file" type="file" /></label>
        </div>
        <div class="row">
          <label>Multiple attachments <input id="multi-file" type="file" multiple /></label>
        </div>
        <div class="row">
          <button type="button" id="chooser-trigger">Choose via button</button>
          <input id="chooser-input" type="file" multiple hidden />
        </div>
        <output id="file-summary" role="status" aria-label="Uploaded files">none</output>
      </section>

      <script>
        const focusState = document.getElementById('focus-state');
        for (const id of ['display-name', 'api-key', 'bio']) {
          const el = document.getElementById(id);
          el.addEventListener('focus', () => { focusState.textContent = 'focused:' + id; });
          el.addEventListener('blur', () => { focusState.textContent = 'blurred:' + id; });
        }

        const delayedOptIn = document.getElementById('delayed-opt-in');
        let delayedChecked = false;
        delayedOptIn.addEventListener('click', (event) => {
          event.preventDefault();
          setTimeout(() => {
            delayedChecked = !delayedChecked;
            delayedOptIn.checked = delayedChecked;
          }, 80);
        });

        const darkSwitch = document.getElementById('dark-switch');
        darkSwitch.addEventListener('click', () => {
          const next = darkSwitch.getAttribute('aria-checked') !== 'true';
          setTimeout(() => {
            darkSwitch.setAttribute('aria-checked', String(next));
          }, 60);
        });

        document.getElementById('prepare-publish').addEventListener('click', () => {
          setTimeout(() => {
            document.getElementById('publish-btn').disabled = false;
          }, 120);
        });

        const detailsToggle = document.getElementById('details-toggle');
        const detailsPanel = document.getElementById('details-panel');
        detailsToggle.addEventListener('click', () => {
          const open = detailsToggle.getAttribute('aria-expanded') === 'true';
          detailsToggle.setAttribute('aria-expanded', String(!open));
          detailsPanel.hidden = open;
        });

        const tabs = [document.getElementById('tab-overview'), document.getElementById('tab-settings')];
        for (const tab of tabs) {
          tab.addEventListener('click', () => {
            for (const other of tabs) other.setAttribute('aria-selected', String(other === tab));
            document.getElementById('tab-output').textContent = tab.textContent;
          });
        }

        async function summarizeFiles(input) {
          const list = Array.from(input.files ?? []);
          if (list.length === 0) {
            document.getElementById('file-summary').textContent = 'none';
            return;
          }
          const parts = [];
          for (const file of list) {
            const text = (await file.text()).trim();
            parts.push(file.name + ':' + text);
          }
          document.getElementById('file-summary').textContent = parts.join(' | ');
        }

        for (const id of ['single-file', 'multi-file', 'chooser-input']) {
          document.getElementById(id).addEventListener('change', (event) => {
            void summarizeFiles(event.currentTarget);
          });
        }

        document.getElementById('chooser-trigger').addEventListener('click', () => {
          document.getElementById('chooser-input').click();
        });
      </script>
    `,
  };
}
