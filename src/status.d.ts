export const REQUEST: "pi-background:status:request:v1";
export const CHANGED: "pi-background:status:changed:v1";
export interface BackgroundItemSummary {
  readonly id: string;
  readonly kind: "job" | "watch";
  readonly state: string;
  readonly startedAt: number;
  readonly linkedJobId?: string;
  readonly endedAt?: number;
  readonly outcome?: string;
  readonly noticeState?: string;
}
export interface BackgroundStatusV1 {
  readonly version: 1;
  readonly sessionId: string;
  readonly generation: string;
  readonly revision: number;
  readonly quiescence: "idle" | "busy" | "unknown";
  readonly counts: Readonly<{
    runningJobs: number;
    waitingWatches: number;
    readyNotices: number;
    inFlightSamples: number;
    pendingCleanup: number;
  }>;
  readonly items: readonly BackgroundItemSummary[];
}
export interface StatusRequest {
  sessionId: string;
  respond: (snapshot: BackgroundStatusV1) => void;
}
