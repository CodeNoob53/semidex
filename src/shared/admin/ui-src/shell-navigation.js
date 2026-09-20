// A disclosure on small screens: navigation occupies its own row rather than
// squeezing the reader. Both editions use the same keyboard and route behavior.
export function initShellNavigation({ root = document, win = window, signal } = {}) {
  const toggle = root.querySelector('#nav-toggle');
  const layout = root.querySelector('.layout');
  const sidebar = root.querySelector('#workspace-navigation');
  const main = root.querySelector('#main');
  root.querySelector('.skip-link')?.addEventListener('click', (event) => {
    event.preventDefault();
    main?.focus();
  }, { signal });
  if (!toggle || !layout || !sidebar) return;

  function setOpen(open, focusTarget) {
    layout.classList.toggle('navigation-open', open);
    toggle.setAttribute('aria-expanded', String(open));
    toggle.textContent = open ? 'Close menu' : 'Menu';
    focusTarget?.focus();
  }
  toggle.addEventListener('click', () => {
    setOpen(toggle.getAttribute('aria-expanded') !== 'true');
  }, { signal });
  root.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && toggle.getAttribute('aria-expanded') === 'true') {
      setOpen(false, toggle);
    }
  }, { signal });
  // A same-route link does not dispatch hashchange; close on either path.
  sidebar.addEventListener('click', (event) => {
    if (event.target.closest('a[href^="#/"]') && toggle.getAttribute('aria-expanded') === 'true') {
      setOpen(false, main);
    }
  }, { signal });
  win.addEventListener('hashchange', () => {
    if (toggle.getAttribute('aria-expanded') === 'true') setOpen(false, main);
  }, { signal });
}
