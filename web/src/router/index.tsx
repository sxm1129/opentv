import { lazy, Suspense, use } from 'react';
import { PortalContainer } from '../productRoot';
import { isHostChromeMode } from '../utils/hostChrome';
import {
  Navigate,
  createBrowserRouter,
  useParams,
  type RouteObject,
} from 'react-router';
import { isMaasOnly, useAppStore } from '../store/useAppStore';
import { loadModuleWithRetry } from '../utils/lazyWithRetry';
import {
  AiAppsPage,
  AssetsPage,
  CanvasPage,
  CommunityPage,
  HomePage,
  HomeShell,
  InteractiveHubPage,
  InteractiveWorkspacePage,
  McpPage,
  NotFoundPage,
  PluginsPage,
  PricingPage,
  ProjectsPage,
  RemakePage,
  ReviewPlayerPage,
  SettingsPage,
  SkillsPage,
  StoryboardPage,
  UsagePage,
  WorkspaceLayout,
} from './lazyPages';
import { buildWorkspacePath } from './paths';

declare const __OPENTV_MOUNTED__: boolean;
const mountedRouterBuild = typeof __OPENTV_MOUNTED__ !== 'undefined' && __OPENTV_MOUNTED__;
const LazyCloudRouteGuard = mountedRouterBuild
  ? null
  : lazy(() => import('../components/common/CloudRouteGuard').then((m) => ({ default: m.CloudRouteGuard })));

const cloudGuard = (children: React.ReactNode, capability?: 'remake' | 'interactive' | 'director3d') => {
  if (mountedRouterBuild || !LazyCloudRouteGuard || typeof document === 'undefined' || document.documentElement?.dataset?.opentvCloud !== '1') {
    return children;
  }
  return <Suspense fallback={null}><LazyCloudRouteGuard capability={capability}>{children}</LazyCloudRouteGuard></Suspense>;
};

const LazyRootRouteErrorBoundary = lazy(() =>
  import('../components/common/RootRouteErrorBoundary').then((m) => ({
    default: m.RootRouteErrorBoundary,
  })),
);

function PricingRoute() {
  const enabled = useAppStore(s => s.runtimeConfig.featureFlags.pricingPageEnabled && !isMaasOnly(s));
  return use(PortalContainer) || isHostChromeMode() || !enabled ? <NotFoundPage /> : <PricingPage />;
}

function ProjectIndexRedirect() {
  const { projectId } = useParams<{ projectId: string }>();
  const project = useAppStore((s) =>
    projectId ? s.projects.find((p) => p.id === projectId) : undefined,
  );
  if (!projectId) {
    return <Navigate to="/" replace />;
  }
  const defaultCanvasId = project?.activeCanvasId ?? project?.canvases?.[0]?.id;
  return <Navigate to={buildWorkspacePath(projectId, 'canvas', defaultCanvasId)} replace />;
}

function RootRouteErrorBoundary() {
  return (
    <Suspense fallback={<div className="otv-route-error" role="alert" data-testid="root-route-error-boundary" />}>
      <LazyRootRouteErrorBoundary />
    </Suspense>
  );
}

export const appRoutes: RouteObject[] = [
  {
    path: '/review/:token',
    element: mountedRouterBuild ? <NotFoundPage /> : (
      <Suspense fallback={null}>
        <ReviewPlayerPage />
      </Suspense>
    ),
    ErrorBoundary: RootRouteErrorBoundary,
  },
  {
    path: '/',
    lazy: async () => ({
      Component: (await loadModuleWithRetry(() => import('../layouts/RootLayout'))).RootLayout,
    }),
    ErrorBoundary: RootRouteErrorBoundary,
    children: [
      {
        path: 'settings/:section?',
        element: <SettingsPage />,
      },
      {
        path: 'projects/:projectId',
        element: <WorkspaceLayout />,
        children: [
          { index: true, element: <ProjectIndexRedirect /> },
          { path: 'canvas/:canvasId?', element: <CanvasPage /> },
          { path: 'storyboard/:canvasId?', element: <StoryboardPage /> },
          { path: 'interactive/:canvasId?', element: mountedRouterBuild ? <InteractiveWorkspacePage /> : cloudGuard(<InteractiveWorkspacePage />, 'interactive') },
        ],
      },
      {
        element: <HomeShell />,
        children: [
          { index: true, element: <HomePage /> },
          { path: 'remake', element: mountedRouterBuild ? <RemakePage /> : cloudGuard(<RemakePage />, 'remake') },
          { path: 'interactive', element: mountedRouterBuild ? <InteractiveHubPage /> : cloudGuard(<InteractiveHubPage />, 'interactive') },
          { path: 'projects', element: <ProjectsPage /> },
          { path: 'assets', element: <AssetsPage /> },
          { path: 'mcp-hub', element: mountedRouterBuild ? <McpPage /> : cloudGuard(<McpPage />) },
          { path: 'plugins', element: <PluginsPage /> },
          { path: 'pricing', element: <PricingRoute /> },
          { path: 'usage', element: <UsagePage /> },
          { path: 'academy', element: <CommunityPage mode="academy" /> },
          { path: 'featured', element: <CommunityPage mode="featured" /> },
          { path: 'challenge', element: <CommunityPage mode="challenge" /> },
          { path: 'skills', element: <SkillsPage /> },
          {
            path: 'apps',
            element: mountedRouterBuild ? (
              <NotFoundPage />
            ) : (
              <Suspense fallback={null}>
                <AiAppsPage />
              </Suspense>
            ),
          },
          { path: '*', element: <NotFoundPage /> },
        ],
      },
    ],
  },
];

export function createAppRouter(basename?: string) {
  return createBrowserRouter(appRoutes, { basename });
}
