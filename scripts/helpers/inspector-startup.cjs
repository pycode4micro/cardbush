const assert = require('node:assert/strict');
const { setTimeout: pause } = require('node:timers/promises');

// One shared deadline for the first real navigation, including Chromium cold start.
// Subsequent actions keep their own shorter limits.
module.exports = function inspectorStartup() {
  const times = {};
  let started, failure;
  const mark = phase => {
    if (started !== undefined && times.ready === undefined) times[phase] ??= Math.round(performance.now() - started);
  };
  const report = () => JSON.stringify({ milliseconds: times, failure });
  async function open(owner, ui, url) {
    const tab = JSON.stringify(url);
    started = performance.now();
    owner.once('will-attach-webview', () => mark('attachRequested'));
    owner.once('did-attach-webview', (_event, guest) => {
      mark('attached');
      guest.once('dom-ready', () => mark('domReady'));
      guest.once('did-finish-load', () => mark('loaded'));
      guest.on('did-fail-load', (_event, code, _description, _url, mainFrame) => {
        if (times.ready === undefined && mainFrame && code !== -3) failure = 'load ' + code;
      });
      guest.once('render-process-gone', (_event, detail) => {
        if (times.ready === undefined) failure = 'guest ' + detail.reason;
      });
    });
    await ui(`browserFixture.open({target:${tab}})`);
    while (!failure && performance.now() - started < 30_000) {
      const state = await ui(`({
        mounted: Boolean(document.querySelector('webview')),
        registration: browserFixture.navigation[${tab}]?.browserRegistration,
        pageId: browserFixture.referenceFor(${tab})?.pageId
      })`);
      if (state.mounted) mark('mounted');
      if (state.registration === 'failed') failure = 'registration';
      if (state.pageId && !failure) {
        assert.ok(times.registered !== undefined, 'Reference published before registration');
        mark('ready');
        console.log('Inspector startup', report());
        return Number(state.pageId);
      }
      await pause(30);
    }
    const phase = times.attached === undefined ? 'attachment' : times.httpRequest === undefined
      ? 'before loopback HTTP' : times.domReady === undefined && times.loaded === undefined
      ? 'document loading' : times.register === undefined ? 'guest discovery'
      : times.registered === undefined ? 'registration' : 'renderer publication';
    assert.fail(`Inspector startup failed at ${phase}: ${report()}`);
  }
  return { mark, report, open };
};
