/** Keyboard input, chords, held modifiers, and contenteditable surface. */

export function renderKeyboard() {
  return {
    title: 'Keyboard · BiDi Testbed',
    body: `
      <h1>Keyboard &amp; Focus</h1>
      <p class="lead">Records keydown/keyup events with modifiers and provides plain inputs plus a <code>contenteditable</code> editor.</p>

      <section class="card">
        <h2>Key event recorder</h2>
        <div class="row">
          <label>Key target <input id="key-input" type="text" placeholder="Focus and press keys" /></label>
          <button type="button" id="clear-key-log">Clear log</button>
        </div>
        <div class="row">
          <span>Last key:</span>
          <output id="last-key" role="status" aria-label="Last key">none</output>
        </div>
        <pre id="key-history" data-testid="key-history"></pre>
      </section>

      <section class="card">
        <h2>Editable surfaces</h2>
        <div class="row">
          <label>First field <input id="field-one" type="text" value="initial" /></label>
          <label>Second field <input id="field-two" type="text" /></label>
        </div>
        <div class="row">
          <div id="rich-editor" role="textbox" aria-label="Rich editor" contenteditable="true" style="min-width: 280px; min-height: 44px; padding: 0.5rem; border: 1px solid var(--border); border-radius: 6px; background: #fff;">Draft text</div>
        </div>
      </section>

      <script>
        const keyInput = document.getElementById('key-input');
        const lastKey = document.getElementById('last-key');
        const keyHistory = document.getElementById('key-history');
        const events = [];

        function formatChord(event) {
          const mods = [];
          if (event.ctrlKey && event.key !== 'Control') mods.push('Control');
          if (event.altKey && event.key !== 'Alt') mods.push('Alt');
          if (event.metaKey && event.key !== 'Meta') mods.push('Meta');
          if (event.shiftKey && event.key !== 'Shift' && event.key.length > 1) mods.push('Shift');
          return mods.length > 0 ? mods.join('+') + '+' + event.key : event.key;
        }

        keyInput.addEventListener('keydown', (event) => {
          const formatted = formatChord(event);
          lastKey.textContent = formatted;
          events.push('down:' + formatted);
          keyHistory.textContent = events.slice(-12).join('\\n');
          if (event.ctrlKey || event.metaKey || event.altKey || event.key === 'Escape') {
            event.preventDefault();
          }
        });

        document.getElementById('clear-key-log').addEventListener('click', () => {
          events.length = 0;
          lastKey.textContent = 'none';
          keyHistory.textContent = '';
        });
      </script>
    `,
  };
}
