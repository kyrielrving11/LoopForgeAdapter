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

/** Monotonic trusted intake. Arrival order confers no permission to switch conversations. */
export class RequestBoundary {
  private sequence = -1;

  check(sequence: number): void {
    if (!Number.isSafeInteger(sequence) || sequence <= this.sequence) throw new Error("Unknown event order");
  }

  record(sequence: number): void {
    this.check(sequence);
    this.sequence = sequence;
  }
}
