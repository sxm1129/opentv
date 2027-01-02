import type { ShellSdk } from '@opendesignai/shell-sdk';
import type { Capabilities } from '@/platform/capabilities';

export function shellCapabilities(sdk: ShellSdk): Capabilities {
  return {
    session: sdk.session,
    billing: {
      getSummary: params => sdk.billing.getSummary(params),
      on: (event, listener) => sdk.billing.on(event, listener),
      openUpgrade: ({ hookId }) => sdk.billing.openCheckout({ hookId }),
    },
    models: sdk.models,
    auth: sdk.available('chrome@1') ? {
      login: () => sdk.chrome.requestSignIn({ mode: 'account' }),
    } : undefined,
  };
}

export function canvasGuard(sdk: ShellSdk, locale: string) {
  const message = /^zh/i.test(locale) ? '画布有未保存的更改。' : 'The canvas has unsaved changes.';
  let applied: boolean | undefined = false;
  let desired = false;
  let closed = false;
  let queue = Promise.resolve();

  function update(dirty: boolean, final = false) {
    if (closed || !sdk.available('chrome@1')) return queue;
    closed = final;
    desired = dirty;
    queue = queue.then(async () => {
      if (!final && (dirty !== desired || dirty === applied)) return;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const result = await sdk.chrome.setLeaveGuard({ guard: dirty ? { message } : null });
          if (result.ok) {
            applied = dirty;
            return;
          }
        } catch {
          // fail-open: a rejected bridge call may still have changed the host guard.
        }
        applied = undefined;
        if (desired !== dirty) return;
      }
    });
    return queue;
  }

  return { set: (dirty: boolean) => update(dirty), dispose: () => update(false, true) };
}
