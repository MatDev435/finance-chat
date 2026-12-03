/**
 * Accessible tabs (WAI-ARIA tabs pattern, automatic activation): one tab in the
 * tab order at a time (roving tabindex); arrow keys, Home and End move between
 * tabs and show the panel at once. Both arrow axes work, because the same list
 * is vertical on large screens and horizontal on small ones.
 */

/** Index of the tab a key moves to, or null when the key is not a tab key. */
export function tabKeyTarget(key, index, count) {
  if (count < 1) return null;
  const moves = { ArrowDown: index + 1, ArrowRight: index + 1, ArrowUp: index - 1, ArrowLeft: index - 1, Home: 0, End: count - 1 };
  if (!(key in moves)) return null;
  return (moves[key] + count) % count;
}

export function createTabs({ list, onSelect = () => {} }) {
  const tabs = () => [...list.querySelectorAll('[role="tab"]')].filter((tab) => !tab.hidden);
  const panelOf = (tab) => document.getElementById(tab.getAttribute('aria-controls'));
  let current = tabs().find((tab) => tab.getAttribute('aria-selected') === 'true')?.dataset.tab ?? tabs()[0]?.dataset.tab;

  function select(name, { focus = false } = {}) {
    const visible = tabs();
    const target = visible.find((tab) => tab.dataset.tab === name) ?? visible[0];
    if (!target) return;
    for (const tab of list.querySelectorAll('[role="tab"]')) {
      const selected = tab === target;
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
      const panel = panelOf(tab);
      if (panel) panel.hidden = !selected;
    }
    if (focus) target.focus();
    // Keep the selected tab visible when the list scrolls sideways (small screens).
    target.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    const changed = current !== target.dataset.tab;
    current = target.dataset.tab;
    if (changed) onSelect(current);
  }

  list.addEventListener('click', (event) => {
    const tab = event.target.closest('[role="tab"]');
    if (tab) select(tab.dataset.tab);
  });

  list.addEventListener('keydown', (event) => {
    const visible = tabs();
    const index = visible.indexOf(document.activeElement);
    if (index < 0) return;
    const target = tabKeyTarget(event.key, index, visible.length);
    if (target === null) return;
    event.preventDefault();
    select(visible[target].dataset.tab, { focus: true });
  });

  return {
    select,
    get current() { return current; },
    /** The list is vertical beside the panels and horizontal above them (small screens). */
    setOrientation(orientation) {
      if (list.getAttribute('aria-orientation') === orientation) return;
      list.setAttribute('aria-orientation', orientation);
      list.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    },
  };
}
