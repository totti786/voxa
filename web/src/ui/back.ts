const STEP = 'voxa-room';

const onOurStep = () => (window.history.state as { step?: string } | null)?.step === STEP;

/**
 * Going back on a phone leaves the page, and the call with it. So a room adds one
 * step to the history, and going back from that is answered here instead.
 *
 * Returns the way to stop, which takes the extra step out again and then calls
 * `done` on the page's own entry.
 */
export function catchBack(onBack: () => void): (done: () => void) => void {
  const step = () => window.history.pushState({ step: STEP }, '');
  // After a reload the step from before is still there.
  if (!onOurStep()) step();
  const answer = () => {
    if (onOurStep()) return;
    step();
    onBack();
  };
  window.addEventListener('popstate', answer);
  return (done) => {
    window.removeEventListener('popstate', answer);
    if (!onOurStep()) return;
    window.addEventListener('popstate', done, { once: true });
    window.history.back();
  };
}
