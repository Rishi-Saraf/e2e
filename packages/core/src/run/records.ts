/** Artifacts produced by one automation session. */
export type ArtifactProducer = { kind: 'step'; stepId: string } | { kind: 'attempt' };

export interface ArtifactRecord {
  id: string;
  kind: 'screenshot' | 'video' | 'download' | 'log';
  mediaType: string;
  path?: string;
  /** A video a hosted service keeps: the `http(s)` URL the report links to, in place of a local `path`. */
  url?: string;
  size?: number;
  sha256?: string;
  /** The configured `ArtifactStore`'s reference for this artifact, when one accepted it. */
  ref?: string;
  /**
   * When a time-based artifact began recording: a video segment's first frame
   * is at or just after this instant, so `step.startedAt - artifact.startedAt`
   * is the step's offset into it.
   */
  startedAt?: string;
  /** The context that produced the artifact when it is not the test's own: one the test made with `launch()`. */
  actor?: string;
  /**
   * Mirrors report-1: how much of the file the runner masked. A screenshot is
   * `complete`; a video is `incomplete`, since a recording masks nothing
   * (a secure field renders its own dots, but anything else the screen
   * showed is in the frames), and is kept as it is; a download is
   * `incomplete` too, bytes the app served and the runner did not rewrite,
   * unless the file is text the session's ledger was run over, which makes
   * it `complete`. report-1 also admits an
   * `incomplete` artifact without a `path`: a video a hosted service keeps,
   * recorded by `url`, or an artifact whose file never appeared or could not
   * be read, which stays `incomplete` without `path`, `size`, or `sha256`.
   */
  redaction: 'complete' | 'incomplete';
  producer: ArtifactProducer;
}
