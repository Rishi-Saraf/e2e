/**
 * One `DOMSnapshot.captureSnapshot` document, read for the one question only
 * the DevTools protocol answers: what a closed shadow root holds that a
 * screenshot must paint over. Pure: the capture reads the snapshot, this
 * answers from it.
 */

/** A `DOMSnapshot` rare-string table: `value[i]` is the string index for node `index[i]`. */
interface RareStrings {
  readonly index: readonly number[];
  readonly value: readonly number[];
}

/** The fields of one `DOMSnapshot.captureSnapshot` document the engine reads. */
export interface SnapshotDocument {
  readonly nodes: {
    readonly nodeName?: readonly number[];
    readonly attributes?: readonly (readonly number[])[];
    readonly parentIndex?: readonly number[];
    /** For every node inside a shadow root, that root's type: `open`, `closed`, or `user-agent`. */
    readonly shadowRootType?: RareStrings;
  };
  readonly layout: {
    readonly nodeIndex: readonly number[];
  };
}

/** Elements a screenshot paints over besides a secure field's value: the nested documents the engine does not read. */
export const MASKED_TAGS: readonly string[] = ['IFRAME', 'FRAME', 'WEBVIEW', 'EMBED', 'OBJECT'];

export class DomSnapshot {
  private readonly strings: readonly string[];
  private readonly names: readonly number[];
  private readonly parents: readonly number[];
  private readonly attributePairs: readonly (readonly number[])[];
  private readonly closedShadow: ReadonlySet<number>;
  private readonly layout: readonly number[];

  constructor(document: SnapshotDocument, strings: readonly string[]) {
    const { nodes, layout } = document;
    this.strings = strings;
    this.names = nodes.nodeName ?? [];
    this.parents = nodes.parentIndex ?? [];
    this.attributePairs = nodes.attributes ?? [];
    this.layout = layout.nodeIndex;
    const types = nodes.shadowRootType;
    this.closedShadow = new Set(types?.index.filter((_, at) => strings[types.value[at]!] === 'closed'));
  }

  /**
   * How many rendered elements a screenshot must paint over and a selector
   * cannot reach: password inputs and nested documents inside a closed shadow
   * root, at any depth. The snapshot enters every shadow root, whoever
   * attached it and whenever. Every other such element in the document, open
   * shadow roots included, a selector mask covers.
   */
  unmaskableCount(): number {
    if (this.closedShadow.size === 0) return 0;
    const rendered = new Set(this.layout);
    let count = 0;
    this.names.forEach((_, index) => {
      const name = this.strings[this.names[index]!] ?? '';
      if (!this.isPassword(name, index) && !MASKED_TAGS.includes(name)) return;
      if (!rendered.has(index)) return;
      for (let at = index; at >= 0; at = this.parents[at] ?? -1) {
        if (this.closedShadow.has(at)) {
          count += 1;
          return;
        }
      }
    });
    return count;
  }

  private isPassword(name: string, index: number): boolean {
    if (name !== 'INPUT') return false;
    const pairs = this.attributePairs[index] ?? [];
    for (let at = 0; at + 1 < pairs.length; at += 2) {
      if ((this.strings[pairs[at]!] ?? '').toLowerCase() === 'type') return (this.strings[pairs[at + 1]!] ?? '').toLowerCase() === 'password';
    }
    return false;
  }
}
