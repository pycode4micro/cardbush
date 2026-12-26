const assert = require('node:assert/strict');

// Reopen the closed tab in the real inspector. Reject the first registration,
// then hold its successful retry until we have checked the actual @ picker.
module.exports = async function reopenWithFaults({ ui, url, until, register, setRegister }) {
  const tab = JSON.stringify(url);
  let attempts = 0, pendingId, release;
  const gate = new Promise(resolve => { release = resolve; });
  setRegister((event, input) => {
    if (input.tabId !== url) return register(event, input);
    if (++attempts === 1) throw Error('Expected test fault: reject first registration');
    register(event, input);
    pendingId = input.guestWebContentsId;
    return gate;
  });
  try {
    await ui(`{
      window.getterFailures = [];
      document.addEventListener('dom-ready', function inject(event) {
        const view = event.target;
        if (view.tagName !== 'WEBVIEW' || view.getAttribute('src') !== ${tab}) return;
        document.removeEventListener('dom-ready', inject, true);
        // Force recovery from successful did-finish-load, even if dom-ready
        // was missed. All seven native getters independently throw once.
        event.stopImmediatePropagation();
        for (const key of ['getWebContentsId', 'getTitle', 'getURL', 'isCurrentlyAudible', 'isAudioMuted', 'canGoBack', 'canGoForward']) {
          const original = view[key];
          Object.defineProperty(view, key, { configurable: true, writable: true, value() {
            view[key] = original;
            getterFailures.push(key);
            throw Error('Injected ' + key);
          } });
        }
      }, true);
      browserFixture.open({target:${tab}});
    }`);
    await until(() => pendingId, 'Registration retry did not reach the main process');
    await until(() => ui(`browserFixture.navigation[${tab}]?.browserRegistration === 'pending'`), 'Missing pending registration');
    assert.equal(await ui(`browserFixture.navigation[${tab}].guestWebContentsId`), pendingId);
    assert.equal(await ui(`Boolean(browserFixture.referenceFor(${tab}))`), false, 'no @ selection before ACK');
    release();
    await until(() => ui(`browserFixture.referenceFor(${tab})?.pageId === '${pendingId}'`), 'ACK did not enable exact @ selection');
    assert.equal(await ui('new Set(getterFailures).size'), 7);
    // A later metadata failure must not revoke the already-confirmed identity.
    await ui(`{
      const view = document.querySelector('.right-inspector-tab-page.active webview');
      const audio = view.isAudioMuted;
      view.isAudioMuted = () => { view.isAudioMuted = audio; throw Error('Injected audio read failure'); };
      view.dispatchEvent(new Event('page-title-updated'));
      new Promise(resolve => setTimeout(resolve, 0));
    }`);
    assert.equal(await ui(`browserFixture.referenceFor(${tab})?.pageId`), String(pendingId));
    assert.equal(attempts, 2);
    console.log('Inspector registration passed: missed dom-ready, transient getters, one rejection, gated ACK and exact @ selection.');
  } finally {
    release();
    setRegister(register);
  }
};
