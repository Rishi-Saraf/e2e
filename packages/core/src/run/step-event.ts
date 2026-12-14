/** The closed step kind set; the type is derived from it, so the two cannot drift. */
export const STEP_KINDS = ['agent', 'locator', 'assertion', 'screen', 'app', 'session', 'resource', 'step'] as const;

/** Characters of an event's detail the report admits. */
export const MAX_EVENT_DETAIL_CHARS = 300;

/** Structured network request recorded on a `kind: 'network'` step event. */
export interface StepEventNetwork {
  readonly method: string;
  readonly url: string;
  readonly status?: number;
  readonly error?: string;
  readonly resourceType?: string;
  readonly contentType?: string;
  readonly responseBytes?: number;
  /** Redacted, clipped response body (failed responses or small JSON). */
  readonly responseBody?: string;
}

/** A poll, model call, policy decision, navigation, network request, or other event recorded during a public step. */
export interface StepEvent {
  /**
   * `navigation` is where the app went on its own (a navigation the engine did
   * not start, a tab, a frame), in `detail`. `network` is an HTTP request
   * observed on the handle, with structured details in `network`.
   */
  kind: 'poll' | 'observation' | 'model' | 'policy' | 'engine' | 'schema' | 'navigation' | 'network';
  /**
   * When the event began, not when it was recorded. A `model` event carries
   * the moment the request went out even when the executor reports the turn
   * after the tool calls it made, so events sorted by `startedAt` are in
   * causal order while `events` itself is in recording order.
   */
  startedAt: string;
  durationMs: number;
  status: 'passed' | 'failed' | 'cancelled';
  name?: string;
  count?: number;
  /**
   * Prompt and completion tokens of one model call, when the provider
   * reported both; `count` is their sum. Lets a live reporter show the split.
   */
  inputTokens?: number;
  outputTokens?: number;
  bytes?: number;
  decision?: 'allowed' | 'denied';
  code?: string;
  /**
   * Redacted description of the event, such as `tap button "Approve"`,
   * `fill secret "password" into textbox "Password"`. Driver action events
   * carry one so a live reporter can render the act without a side lookup;
   * secret values never appear (the name stands in), and the text is bounded.
   */
  detail?: string;
  /**
   * Bounded, redacted excerpt of the reasoning a model turn produced, when
   * the provider returns one. Lets a live reporter show why the model acted,
   * not just that it did. Secrets never reach model input, and the attempt
   * redactor runs over the excerpt regardless; the full text lives in the AI
   * trace, never here.
   */
  reasoning?: string;
  /** Structured HTTP details for a `kind: 'network'` step event. */
  network?: StepEventNetwork;
}
