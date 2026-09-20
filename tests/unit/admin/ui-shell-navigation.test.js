import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML, Event } from 'linkedom';
import { initShellNavigation } from '../../../src/shared/admin/ui-src/shell-navigation.js';

function setup() {
  const { document, window } = parseHTML(`<html><body>
    <a class="skip-link" href="#main">Skip to content</a>
    <button id="nav-toggle" aria-expanded="false">Menu</button>
    <div class="layout"><nav id="workspace-navigation"><a href="#/">Overview</a></nav>
    <main id="main" tabindex="-1"></main></div></body></html>`);
  const toggle = document.querySelector('#nav-toggle');
  const main = document.querySelector('#main');
  let focused = null;
  toggle.focus = () => { focused = 'toggle'; };
  main.focus = () => { focused = 'main'; };
  initShellNavigation({ root: document, win: window });
  return { document, window, toggle, focused: () => focused };
}

describe('responsive shell navigation', () => {
  it('opens and closes the menu, restores focus on Escape', () => {
    const { document, toggle, focused } = setup();
    toggle.click();
    assert.equal(toggle.getAttribute('aria-expanded'), 'true');
    assert.ok(document.querySelector('.layout').classList.contains('navigation-open'));
    const escape = new Event('keydown');
    escape.key = 'Escape';
    document.dispatchEvent(escape);
    assert.equal(toggle.getAttribute('aria-expanded'), 'false');
    assert.equal(focused(), 'toggle');
  });
  it('closes when selecting even the current route and focuses the content', () => {
    const { document, toggle, focused } = setup();
    toggle.click();
    document.querySelector('nav a').click();
    assert.equal(toggle.getAttribute('aria-expanded'), 'false');
    assert.equal(focused(), 'main');
  });
  it('closes on route changes from outside the navigation', () => {
    const { window, toggle, focused } = setup();
    toggle.click();
    window.dispatchEvent(new Event('hashchange'));
    assert.equal(toggle.getAttribute('aria-expanded'), 'false');
    assert.equal(focused(), 'main');
  });
  it('skip to content preserves the hash route instead of navigating to #main', () => {
    const { document, focused } = setup();
    const click = new Event('click', { bubbles: true, cancelable: true });
    document.querySelector('.skip-link').dispatchEvent(click);
    assert.equal(click.defaultPrevented, true);
    assert.equal(focused(), 'main');
  });
});
