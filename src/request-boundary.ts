/** Only an application that knows both arrival order and actual reply
 * delivery may enable this in-memory preference. Sequence spans both events. */
type Key = { source: string; messageId: string; revision: string };
export type TrustedRequest = {
  requestId: string;
  sourceKey: Key;
  original: string;
  /** Only the issuer can declare display scope and shared template roles. */
  parts?: { id: string; start: number; end: number;
    scope?: "persistent" | "request" | "reference"; shareKey?: string }[];
  focusRequestIds?: string[];
  inactiveRequestIds?: string[];
  relation: { kind: "new" | "unspecified" } | { kind: "supplement"; target: Key }
    | { kind: "replace" | "withdraw"; target: Key; range: { whole: true } | { partIds: string[] } };
};
export type AnswerReceipt = { source: string; requestId: string; sequence: number };

const key = (source: string, id: string) => JSON.stringify([source, id]);

export class RequestBoundary {
  private sequence = -1;
  private readonly seen = new Set<string>();
  private pending: { request: string; answered?: true; target?: string } | undefined;

  check(sequence: number): void {
    if (!Number.isSafeInteger(sequence) || sequence <= this.sequence) throw new Error("Unknown event order");
  }

  record(input: TrustedRequest, sequence: number, stored: boolean): void {
    this.check(sequence);
    this.sequence = sequence;
    const id = key(input.sourceKey.source, input.requestId);
    if (input.relation.kind !== "new") return;
    const first = !this.seen.has(id);
    this.seen.add(id);
    if (stored && first && this.pending?.answered && !this.pending.target && this.pending.request !== id)
      this.pending.target = id;
  }

  resetScope(): void {
    this.pending = undefined;
    this.seen.clear();
  }

  preference(action: unknown, scope: { source: string; requestId: string } | null): void {
    if (action === "cancel") { this.pending = undefined; return; }
    if (action !== "reserve" || !scope) throw new Error("No confirmed request identity");
    const request = key(scope.source, scope.requestId);
    if (this.pending && this.pending.request !== request) throw new Error("Cancel the earlier preference first");
    this.pending ??= { request };
  }

  confirm(receipt: AnswerReceipt): void {
    this.check(receipt.sequence);
    this.sequence = receipt.sequence;
    if (this.pending?.request === key(receipt.source, receipt.requestId)) this.pending.answered = true;
  }

  get due(): boolean { return !!this.pending?.target; }
  consumed(): void { if (this.due) this.pending = undefined; }
}
