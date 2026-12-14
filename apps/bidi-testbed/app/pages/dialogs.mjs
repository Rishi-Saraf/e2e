/** Native browser dialogs: alert, confirm, prompt, chained, delayed, and beforeunload. */

export function renderDialogs() {
  return {
    title: 'Dialogs · BiDi Testbed',
    body: `
      <h1>Native Dialogs</h1>
      <p class="lead">Exercises <code>context.onDialog</code> for <code>alert</code>, <code>confirm</code>, <code>prompt</code>, chained dialogs, <code>beforeunload</code>, and unhandled dialog reporting.</p>

      <section class="card">
        <div class="row">
          <button type="button" id="trigger-alert">Open alert</button>
          <button type="button" id="trigger-confirm">Open confirm</button>
          <button type="button" id="trigger-prompt">Open prompt</button>
          <button type="button" id="trigger-chain">Open chained dialogs</button>
          <button type="button" id="trigger-delayed">Open delayed alert (120ms)</button>
        </div>
        <div class="row">
          <button type="button" id="arm-beforeunload">Arm beforeunload</button>
          <a href="/navigation" id="leave-page">Leave page</a>
          <span>Result:</span>
          <output id="dialog-result" role="status" aria-label="Dialog result">none</output>
        </div>
      </section>

      <script>
        const result = document.getElementById('dialog-result');

        document.getElementById('trigger-alert').addEventListener('click', () => {
          alert('BiDi alert message');
          result.textContent = 'alert:closed';
        });

        document.getElementById('trigger-confirm').addEventListener('click', () => {
          const accepted = confirm('Proceed with BiDi action?');
          result.textContent = 'confirm:' + String(accepted);
        });

        document.getElementById('trigger-prompt').addEventListener('click', () => {
          const answer = prompt('Enter release codename:', 'aurora');
          result.textContent = 'prompt:' + (answer === null ? 'dismissed' : answer);
        });

        document.getElementById('trigger-chain').addEventListener('click', () => {
          const first = confirm('Step 1 confirm?');
          const second = prompt('Step 2 label:', 'default-step');
          result.textContent = 'chain:' + String(first) + ':' + (second === null ? 'dismissed' : second);
        });

        document.getElementById('trigger-delayed').addEventListener('click', () => {
          setTimeout(() => {
            alert('Delayed BiDi alert');
            result.textContent = 'delayed:closed';
          }, 120);
        });

        let guardUnload = false;
        document.getElementById('arm-beforeunload').addEventListener('click', () => {
          guardUnload = true;
          result.textContent = 'beforeunload:armed';
        });
        window.addEventListener('beforeunload', (event) => {
          if (!guardUnload) return;
          event.preventDefault();
          event.returnValue = '';
        });
      </script>
    `,
  };
}
