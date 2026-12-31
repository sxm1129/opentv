import { BRAND } from '@shared/brand';
import { isBasePath, type ProductMount } from '@opendesignai/contracts';
import { connectShell } from '@opendesignai/shell-sdk';
import { ShellProvider } from '@opendesignai/shell-sdk/react';
import { createRoot } from 'react-dom/client';
import { RouterProvider } from 'react-router/dom';
import '@/styles/tokens.css';
import '@/styles/global.css';
import '@/styles/toast.css';
import { bindShellHost } from '@/host';
import manifest from '../open-design.json';
import { PortalContainer } from '@/productRoot';
import { loadModuleWithRetry } from '@/utils/lazyWithRetry';
import { canvasGuard, shellCapabilities } from './host';
import { shellPreferences } from './preferences';

let mounted = false;

export const mount: ProductMount = async (el, ctx) => {
  if (typeof ctx.basePath !== 'string' || !isBasePath(ctx.basePath)) throw new Error(`Invalid ${BRAND.displayName} base path`);
  if (mounted) throw new Error(`${BRAND.displayName} is already mounted`);
  mounted = true;
  const cleanup: Array<() => void | Promise<void>> = [];
  let disposal: Promise<void> | undefined;
  const unmount = () => disposal ??= dispose();
  async function dispose() {
    const errors: unknown[] = [];
    for (const release of cleanup.splice(0).reverse()) {
      try {
        await release();
      } catch (error) {
        errors.push(error);
      }
    }
    mounted = false;
    if (errors.length) throw new AggregateError(errors, `${BRAND.displayName} cleanup failed`);
  }

  try {
    const sdk = await connectShell(ctx.bridge);
    cleanup.push(bindShellHost(sdk));
    const [
      preferences,
      account,
      { formatUserError },
      { mountApi },
      { initializeStore },
      { createAppRouter },
    ] = await Promise.all([
      shellPreferences(sdk.storage),
      sdk.session.getAccount(),
      loadModuleWithRetry(() => import('@/utils/errorDisplay'), { allowReload: false }),
      loadModuleWithRetry(() => import('@/api/transport'), { allowReload: false }),
      loadModuleWithRetry(() => import('@/store/useAppStore'), { allowReload: false }),
      loadModuleWithRetry(() => import('@/router'), { allowReload: false }),
    ]);
    // Keep the API alive until the store has flushed its last canvas edit.
    cleanup.push(mountApi({ manifest, sdk, account: account.ok ? account.data : undefined }));
    const guard = canvasGuard(sdk, ctx.locale);
    cleanup.push(guard.dispose);
    const doc = el.ownerDocument;
    const root = doc.createElement('div');
    const viewport = doc.createElement('div');
    const portalRoot = doc.createElement('div');
    portalRoot.dataset.opentvPortals = '';
    root.append(viewport, portalRoot);
    el.append(root);
    cleanup.push(() => root.remove());

    const store = initializeStore(preferences, {
      formatUserError,
      root,
      capabilities: shellCapabilities(sdk),
      locale: ctx.locale,
      setLocale: (locale) => { void sdk.i18n.setLocale({ locale }); },
    });
    cleanup.push(store.dispose);
    if (sdk.available('chrome@1')) {
      const { canvasSaves } = store;
      cleanup.push(canvasSaves.subscribe(() => { void guard.set(canvasSaves.hasUnsavedChanges()); }));
      cleanup.push(sdk.chrome.on('leaveRequested', () => { void canvasSaves.flushAll(); }));
    }
    cleanup.push(sdk.i18n.on('localeChanged', ({ locale }) => store.setLocale(locale)));
    const reflectTheme = () => {
      const theme = (el.closest('[data-theme]') ?? doc.documentElement).getAttribute('data-theme');
      if (theme) store.setTheme(theme === 'light' || theme === 'paper' ? 'light' : 'dark');
    };
    reflectTheme();
    const observer = new MutationObserver(reflectTheme);
    cleanup.push(() => observer.disconnect());
    const options = { attributes: true, attributeFilter: ['data-theme'] };
    observer.observe(doc.documentElement, options);
    for (let ancestor: Element | null = el; ancestor && ancestor !== doc.documentElement; ancestor = ancestor.parentElement) {
      observer.observe(ancestor, options);
    }

    const router = createAppRouter(ctx.basePath);
    cleanup.push(() => router.dispose());
    const renderer = createRoot(viewport);
    cleanup.push(() => renderer.unmount());
    renderer.render(
      <ShellProvider context={ctx} sdk={sdk}>
        <PortalContainer value={portalRoot}>
          <RouterProvider router={router} />
        </PortalContainer>
      </ShellProvider>,
    );
    return { unmount };
  } catch (error) {
    try {
      await unmount();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], `${BRAND.displayName} mount and cleanup failed`);
    }
    throw error;
  }
};
