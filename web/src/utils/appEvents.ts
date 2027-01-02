// Typed in-process pub-sub helper for internal web events that do not cross
// realm or host boundaries. Keeps listeners scoped without touching window.

export type AppEventListener<T> = (payload: T) => void;

export interface AppEventChannel<T> {
  emit(payload: T): void;
  subscribe(listener: AppEventListener<T>): () => void;
}

export function createAppEventChannel<T>(): AppEventChannel<T> {
  const listeners = new Set<AppEventListener<T>>();
  return {
    emit(payload) {
      for (const listener of Array.from(listeners)) {
        if (listeners.has(listener)) {
          listener(payload);
        }
      }
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
