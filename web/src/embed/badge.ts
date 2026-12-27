const LOOK = `
:host { display: inline-block; vertical-align: middle; }
:host([hidden]) { display: none; }
a { display: inline-flex; align-items: center; gap: .4em; color: inherit; text-decoration: none; white-space: nowrap; }
a:hover, a:focus-visible { text-decoration: underline; text-underline-offset: .2em; }
a:focus { outline: none; }
svg { height: 1em; width: auto; flex: none; }
`;
// The arms of web/brand/mark-mono.svg.
const MARK = '<svg viewBox="4 6 40 37" aria-hidden="true" fill="currentColor"><path d="M4.6 6.6 14 6.6 22.8 42.2 21.5 42.2Z"/><path d="M43.4 6.6 34 6.6 25.2 42.2 26.5 42.2Z"/></svg>';

/**
 * `<voxa-badge>`: "Powered by Voxa", linking to Voxa. It takes its font, size
 * and colour from wherever it is put, and nothing on the page can restyle it by accident.
 */
export function defineBadge(home: string): void {
  if (typeof customElements === 'undefined' || customElements.get('voxa-badge')) return;
  customElements.define('voxa-badge', class extends HTMLElement {
    constructor() {
      super();
      const root = this.attachShadow({ mode: 'open' });
      // A new tab: following it here would end the call.
      root.innerHTML = `<style>${LOOK}</style><a part="link" dir="ltr" target="_blank" rel="noopener">${MARK}<span>Powered by Voxa</span></a>`;
      root.querySelector('a')!.href = home;
    }
  });
}
