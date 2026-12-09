import { uiText } from '../i18n';
import { Component, lazy, useState, type ComponentType, type ReactNode } from 'react';

class ModuleLoadError extends Error {
  constructor(readonly moduleName: string, cause: unknown) {
    super(`Unable to load ${moduleName}`, { cause });
  }
}

class ModuleLoadBoundary extends Component<{
  children: ReactNode;
  fallback: () => ReactNode;
}, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError(error: unknown) {
    // Keep actual rendering bugs visible to the owning feature's boundary.
    if (!(error instanceof ModuleLoadError)) throw error;
    return { failed: true };
  }

  componentDidCatch(error: ModuleLoadError) {
    void window.cardbushDesktop?.writeDebugLog?.('renderer-lifecycle', {
      stage: 'deferred-module-unavailable',
      module: error.moduleName,
      error: error.cause instanceof Error ? error.cause.message : String(error.cause),
    }).catch(() => undefined);
  }

  render() {
    return this.state.failed ? this.props.fallback() : this.props.children;
  }
}

// A rejected React.lazy promise is cached. A retry needs both a fresh lazy
// component and a fresh boundary, without remounting the surrounding workspace.
export function recoverableLazy<P extends object>(
  name: string,
  load: () => Promise<{ default: ComponentType<P> }>,
  fallback: (props: P, retry: () => void) => ReactNode,
) {
  const createResource = () => {
    let ready: ComponentType<P> | undefined;
    let pending: ReturnType<typeof load> | undefined;
    const request = () => pending ??= (async () => {
      try {
        const module = await load();
        ready = module.default;
        return module;
      } catch (cause) {
        throw new ModuleLoadError(name, cause);
      }
    })();
    const deferred = lazy(request);
    return { request, component: () => ready ?? deferred };
  };
  // React discards hooks from an initial suspended render. Share the initial
  // identity outside the render, or every replay would start loading again.
  let resource = createResource();
  function DeferredComponent(props: P) {
    const [{ Loaded, attempt }, setLoad] = useState(() => ({ Loaded: resource.component(), attempt: 0 }));
    const retry = () => {
      resource = createResource();
      setLoad({ Loaded: resource.component(), attempt: attempt + 1 });
    };
    return (
      <ModuleLoadBoundary key={attempt} fallback={() => fallback(props, retry)}>
        <Loaded {...props} />
      </ModuleLoadBoundary>
    );
  }
  // A new consumer can render synchronously after preloading. A failed preload
  // is still reported by the boundary when the feature is actually opened.
  DeferredComponent.preload = () => { void resource.request().catch(() => {}); };
  return DeferredComponent;
}

export function DeferredModuleNotice({
  language,
  retry,
  basicPreview = false,
}: {
  language: string;
  retry?: () => void;
  basicPreview?: boolean;
}) {
  return (
    <div className="deferred-module-notice" role="status">
      <span>{basicPreview
        ? uiText(language)('recoverableLazy.showingABasicPreview')
        : uiText(language)('recoverableLazy.thisPanelIsTemporarilyUnavailable')}</span>
      {retry && <button type="button" onClick={retry}>{uiText(language)('common.retry')}</button>}
    </div>
  );
}
