/**
 * Re-exports the hosted browser provider seam owned by `@e2e-dev/core/engine`,
 * preserving `@e2e-dev/web`'s `WebWorkerData` alias and existing imports.
 */

export {
  asBrowserProvider,
  prepareLeases,
  WorkerLeases,
  type BrowserDownloadContext,
  type BrowserLease,
  type BrowserProvider,
  type BrowserProviderDownloads,
  type BrowserProviderScope,
  type BrowserReleaseContext,
  type BrowserRequest,
  type BrowserWorkerData as WebWorkerData,
  type LeaseDownloads,
  type LeaseRecording,
} from '@e2e-dev/core/engine';
