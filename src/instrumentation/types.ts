/**
 * Instrumentation layer — shared types
 *
 * This layer owns all monkey-patch logic for network request interception.
 * Each module (fetch, xhr, miniapp-request) is a self-contained singleton
 * that patches once and supports multiple subscribers.
 */

/**
 * Low-cardinality error classification following OpenTelemetry `error.type`
 * semantic conventions. Designed for aggregation and alerting.
 */
export type NetworkErrorType =
  | 'network.offline'
  | 'network.timeout'
  | 'network.aborted'
  | 'network.connection_refused'
  | 'network.unknown';

/**
 * Structured diagnostic detail attached to failed network events.
 * Provides machine-readable evidence for root-cause analysis.
 */
export interface NetworkErrorDetail {
  /** navigator.onLine value at the time of failure */
  navigatorOnLine?: boolean;
  /** XHR readyState at the time of failure (0-4) */
  readyState?: number;
  /** HTTP status code if one was received (typically 0 for network errors) */
  statusCode?: number;
  /** Browser-original error message or exception toString */
  raw?: string;
}

/**
 * Normalized network request event emitted by all instrumentation modules.
 */
export interface NetworkEvent {
  /** Dispatch-time link, never a completion-time identity lookup. */
  link?: import('../observation/link').LinkV1;
  type: 'fetch' | 'xhr' | 'request';
  url: string;
  method: string;
  status?: number;
  statusText?: string;
  duration: number;
  timestamp: number;
  /** Human-readable error message (backward compatible) */
  error?: string;
  /** Low-cardinality error classification for aggregation */
  errorType?: NetworkErrorType;
  /** Structured diagnostic evidence for debugging */
  errorDetail?: NetworkErrorDetail;
  requestBody?: unknown;
  responseBody?: unknown;
  /** True when Fetch body capture stopped at its byte limit or deadline. */
  responseBodyTruncated?: boolean;
  responseCode?: number | string;
  responseMessage?: string;
}

/** Response metadata available before a Fetch body is read. */
export interface ResponseBodyCaptureContext {
  url: string;
  method: string;
  status: number;
  headers: Headers;
}

/**
 * Options controlling what data the instrumentation captures.
 */
export interface InstrumentOptions {
  /** An installed provider must return a live grant to observe this request. */
  startObservation?: () => import('../observation/link').ResourceObservation | undefined;
  /** Return false to skip capturing a given URL (e.g. log upload endpoints). */
  shouldCapture: (url: string) => boolean;
  captureRequestBody: boolean;
  captureResponseBody: boolean;
  /**
   * Decide whether an individual Fetch response body should be captured.
   * When omitted, only explicit text/JSON/XML content types are eligible;
   * attachments, SSE, binary, and missing content types are skipped.
   */
  shouldCaptureResponseBody?: (context: ResponseBodyCaptureContext) => boolean;
  /** Maximum number of response-body bytes retained from Fetch stream chunks. */
  maxResponseBodySize: number;
  /** Maximum time to wait for Fetch body capture before cancelling it. @default 2000 */
  responseBodyCaptureTimeout?: number;
}

/** Callback receiving captured network events. */
export type NetworkHandler = (event: NetworkEvent) => void;

/** Call to remove a subscriber. When the last subscriber is removed the patch is safely unwound. */
export type Unsubscribe = () => void;
