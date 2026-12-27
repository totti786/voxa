import { describe, it, expect, beforeEach } from 'vitest';
import { forgetCall, saveCall, takeSavedCall } from '../../src/state/session.js';

const call = { roomId: 'General', sessionId: 's', muted: false };

describe('the call a tab was in', () => {
  beforeEach(() => sessionStorage.clear());

  it('is offered once, and only while it is recent', () => {
    saveCall(call, 1000);
    expect(takeSavedCall(61_000)).toMatchObject(call);
    expect(takeSavedCall(61_000)).toBeNull();
    saveCall(call, 1000);
    expect(takeSavedCall(1000 + 11 * 60_000)).toBeNull();
  });

  it('is gone after leaving, and nonsense is ignored', () => {
    saveCall(call);
    forgetCall();
    expect(takeSavedCall()).toBeNull();
    sessionStorage.setItem('voxa-call', '{oops');
    expect(takeSavedCall()).toBeNull();
    sessionStorage.setItem('voxa-call', '{"at":1}');
    expect(takeSavedCall()).toBeNull();
  });
});
