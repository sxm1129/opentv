import type { Hono } from 'hono';
import { createReadStream, existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { withApiEnvironment } from '../../shared/api-environment.ts';
import { standaloneApiPrefix } from '../../shared/api-prefix.ts';
import { BRAND } from '../../shared/brand.ts';
import { injectTrackingRuntimeConfigIntoHtml } from '../../shared/tracking-config.ts';
import { injectUiPreferencesIntoHtml } from '../../shared/ui-preferences.ts';
import type { CloudServerOptions } from '../cloud-contracts.ts';
import { fileValidator } from '../file-cache.ts';
import { injectPrismBootstrapIntoHtml } from '../projects/prism-templates.ts';
import type { TemplateStore } from '../projects/templates.ts';
import type { ProviderService } from '../providers/store.ts';
import { rendererPolicy } from '../renderer-policy.ts';
import { localRequestPort, peerSocket } from '../request-guard.ts';
import type { OpenTvTracker } from '../tracking.ts';

export const STATIC_MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
};

export interface StaticSpaRouteDeps {
  webDistDir: string;
  isPackagedDesktop: boolean;
  hasCanAccessProject: boolean;
  hasRuntimeConfig: boolean;
  asrWsUrl?: string;
  cloud?: CloudServerOptions;
  providers: ProviderService;
  templateStore: TemplateStore;
  tracker: OpenTvTracker;
  readPublicOrigin: () => string | undefined;
  isDirectLoopback: (req: Request) => boolean;
  getConfig: () => unknown;
  markPending: (html: string) => string;
}

export function registerStaticSpaRoutes(app: Hono, deps: StaticSpaRouteDeps): void {
  const {
    webDistDir,
    isPackagedDesktop,
    hasCanAccessProject,
    hasRuntimeConfig,
    asrWsUrl,
    cloud,
    providers,
    templateStore,
    tracker,
    readPublicOrigin,
    isDirectLoopback,
    getConfig,
    markPending,
  } = deps;

  let packagedHtml: string | undefined;
  app.get('*', async (c) => {
    const reqPath = c.req.path;
    if (
      reqPath === standaloneApiPrefix ||
      reqPath.startsWith(standaloneApiPrefix + '/') ||
      reqPath === '/mcp' ||
      reqPath.startsWith('/mcp/')
    ) {
      return c.json({ error: 'Not found' }, 404);
    }

    const safeRel = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '');
    const isStaticAssetRequest =
      safeRel.startsWith('assets/') && safeRel.length > 'assets/'.length;

    const indexPath = path.join(webDistDir, 'index.html');
    const hasDist = existsSync(webDistDir);

    const publicOrigin = readPublicOrigin();
    const hasPublicOrigin = Boolean(publicOrigin && /^https?:\/\//i.test(publicOrigin));

    if (hasDist) {
      if (safeRel !== 'index.html' && !safeRel.includes('..') && !safeRel.includes('\\')) {
        const candidate = path.resolve(webDistDir, safeRel);
        if (candidate.startsWith(webDistDir + path.sep) && existsSync(candidate)) {
          try {
            const info = await stat(candidate);
            if (info.isFile()) {
              const ext = path.extname(candidate).toLowerCase();
              const mime = STATIC_MIME_TYPES[ext] ?? 'application/octet-stream';
              if (hasPublicOrigin && (safeRel === 'robots.txt' || safeRel === 'sitemap.xml')) {
                const text = (await readFile(candidate, 'utf8')).replaceAll(
                  BRAND.websiteUrl,
                  publicOrigin!,
                );
                return new Response(text, {
                  status: 200,
                  headers: {
                    'Content-Type': mime,
                    'Cache-Control': 'no-cache',
                  },
                });
              }
              const validator = fileValidator(
                c.req.raw,
                info,
                safeRel.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
              );
              if (validator.response) return validator.response;
              const stream = c.req.method === 'HEAD' ? null
                : Readable.toWeb(createReadStream(candidate), { strategy: { highWaterMark: 2 } }) as ReadableStream;
              return new Response(stream, {
                headers: { ...validator.headers, 'Content-Type': mime, 'Content-Length': String(info.size) },
              });
            }
          } catch (err) {
            const code = (err as NodeJS.ErrnoException | null)?.code;
            if (code !== 'ENOENT' && code !== 'ENOTDIR') {
              throw err;
            }
          }
        }
      }
    }

    if (isStaticAssetRequest) {
      return c.text('Asset not found', 404, {
        'Cache-Control': 'no-store',
      });
    }

    const noStoreHtmlHeaders = {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': rendererPolicy(''),
      'Cache-Control': 'no-store, no-cache, must-revalidate',
    };
    const escapedDistDir = webDistDir
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;');
    const missingDistDetail = hasPublicOrigin
      ? 'Web UI build not found.'
      : `Web UI build not found at <code>${escapedDistDir}</code>. Run <code>npm run build</code> or <code>npm run dev</code>.`;
    const missingDistHtml = `<!doctype html><html><body style="font-family:sans-serif;padding:32px;background:#0d0d0f;color:#eee"><h2>${BRAND.displayName} Server Running</h2><p>${missingDistDetail}</p></body></html>`;

    if (!hasDist || !existsSync(indexPath)) {
      return new Response(missingDistHtml, {
        status: 200,
        headers: noStoreHtmlHeaders,
      });
    }

    let html: string;
    try {
      html = packagedHtml ?? await readFile(indexPath, 'utf8');
      if (isPackagedDesktop) packagedHtml = html;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT') {
        return new Response(missingDistHtml, {
          status: 503,
          headers: {
            ...noStoreHtmlHeaders,
            'Retry-After': '1',
          },
        });
      }
      throw err;
    }
    const localStudio = !hasCanAccessProject && !hasPublicOrigin && !!localRequestPort(c.req.raw, peerSocket(c));
    const trackingConfig = tracker.getBrowserRuntimeConfig({
      includeDeviceId: localStudio && isDirectLoopback(c.req.raw),
      request: c.req.raw,
    });
    const dshEmbed = c.req.query('hostChrome') === '1' && localStudio;
    noStoreHtmlHeaders['Content-Security-Policy'] = rendererPolicy(
      html, trackingConfig.tracert?.endpoint, dshEmbed, localStudio ? asrWsUrl : undefined, cloud?.extraConnectSrc,
    );
    if (hasPublicOrigin) {
      html = html.replaceAll(BRAND.websiteUrl, publicOrigin!);
    }
    const uiPreferencesBootstrap = await providers.getBootstrappedUiPreferences();
    // Bootstrap the same public snapshot before the first route or promo can mount.
    if (cloud?.cloudModeMarker) html = html.replace('<html ', '<html data-opentv-cloud="1" ');
    if (hasRuntimeConfig) {
      html = html.replace('<html ', `<html data-runtime-config="${encodeURIComponent(JSON.stringify(getConfig()))}" `);
    }
    html = injectUiPreferencesIntoHtml(markPending(html), uiPreferencesBootstrap);
    html = injectTrackingRuntimeConfigIntoHtml(
      injectPrismBootstrapIntoHtml(withApiEnvironment(html), undefined, templateStore.prismCatalog.mode === 'off'),
      trackingConfig,
    );
    return new Response(html, {
      status: 200,
      headers: noStoreHtmlHeaders,
    });
  });
}
