import type { EngineEvent } from '../generated/core';

export type ResourceMutatedEvent = Extract<EngineEvent, { event: 'resource_mutated' }>;
export type FileOpProgressEvent = Extract<EngineEvent, { event: 'file_op_progress' }>;

const mutationListeners = new Set<(evt: ResourceMutatedEvent) => void>();
const progressListeners = new Set<(evt: FileOpProgressEvent) => void>();

export function publishResourceMutated(evt: ResourceMutatedEvent): void {
  for (const listener of mutationListeners) {
    listener(evt);
  }
}

export function subscribeResourceMutated(
  listener: (evt: ResourceMutatedEvent) => void,
): () => void {
  mutationListeners.add(listener);
  return () => {
    mutationListeners.delete(listener);
  };
}

export function publishFileOpProgress(evt: FileOpProgressEvent): void {
  for (const listener of progressListeners) {
    listener(evt);
  }
}

export function subscribeFileOpProgress(
  listener: (evt: FileOpProgressEvent) => void,
): () => void {
  progressListeners.add(listener);
  return () => {
    progressListeners.delete(listener);
  };
}
