/**
 * The pages every intake reads: the web engine's cross-check pages, and the
 * frame and locator pages below. None of the cross-check pages has a frame a
 * read enters, and frames are where the engines' readers and projections were
 * written apart, so these cover what those leave out. The locator pages cover
 * cases that only locator queries distinguish and page reads don't show.
 */

import { FIXTURE_PAGES, type FixturePage } from '../../../packages/web/tests/crosscheck/fixtures.ts';

type Page = FixturePage & {
  /** Extra labels to query in `src/queries.ts` when the reference read omits them. */
  readonly labels?: readonly string[];
};

const FRAME_PAGES: readonly FixturePage[] = [
  {
    name: 'frame with a border and padding',
    html: `
      <h1>Outside</h1>
      <iframe title="Offers" style="width:300px;height:120px;border:3px solid;padding:5px"
        srcdoc="<h2>Inside</h2><button>Accept</button><a href='/terms'>Terms</a>"></iframe>
    `,
  },
  {
    name: 'nested, hidden, off-site, and overflowing frames',
    html: `
      <iframe title="Outer" style="width:400px;height:200px"
        srcdoc="<p>Outer text</p><iframe title='Inner' style='width:200px;height:80px' srcdoc='<button>Deep</button>'></iframe>"></iframe>
      <iframe title="Hidden" style="visibility:hidden;width:100px;height:50px" srcdoc="<button>Unseen</button>"></iframe>
      <iframe title="Elsewhere" style="width:100px;height:50px" src="data:text/html,<button>Opaque</button>"></iframe>
      <iframe title="Overflowing" style="width:120px;height:40px"
        srcdoc="<button style='width:400px;height:200px;border:4px solid'>Wide</button>"></iframe>
    `,
  },
  {
    name: 'frame in a shadow root',
    html: `
      <div id="frame-host"></div>
      <script>
        document.getElementById('frame-host').attachShadow({ mode: 'open' }).innerHTML =
          '<iframe title="Shadowed" style="width:200px;height:60px" srcdoc="<button>In a shadow frame</button>"></iframe>';
      </script>
    `,
  },
];

const LOCATOR_PAGES: readonly Page[] = [
  {
    name: 'labels beside a name from content',
    html: `
      <button>Contacts</button>
      <div role="tab" aria-label="Contacts">C</div>
      <div id="shadow-email"></div>
      <label for="email">Email</label><input id="email" data-testid="light-email">
      <label for="x">Email <span aria-hidden="true">*</span></label><input id="x" data-testid="starred-email">
      <label id="other-label">Other</label><input aria-label="Name" aria-labelledby="other-label">
      <canvas><button aria-label="Chart options">Options</button></canvas>
      <script>
        document.getElementById('shadow-email').attachShadow({ mode: 'open' }).innerHTML =
          '<label>Email <input data-testid="shadow-email"></label>';
      </script>
    `,
    // The reference read omits overridden labels and canvas fallback content.
    labels: ['Name', 'Chart options'],
  },
  {
    name: 'widgets labelled by controls',
    html: `
      <div role="treeitem" aria-labelledby="row-link">
        <a id="row-link" href="#alpha" aria-label="Alpha item, status idle">Alpha item</a>
      </div>
      <button id="trig" aria-label="Terminal font: JetBrains Mono"><span>JetBrains Mono</span></button>
      <div role="listbox" aria-label="Terminal font" aria-labelledby="trig"><div role="option">Mono</div></div>
    `,
    labels: ['Terminal font'],
  },
];

export const PAGES: readonly Page[] = [
  // The reference read omits the native label overridden by aria-label.
  ...FIXTURE_PAGES.map((page) => page.name === 'names' ? { ...page, labels: ['Loses'] } : page),
  ...FRAME_PAGES,
  ...LOCATOR_PAGES,
];
