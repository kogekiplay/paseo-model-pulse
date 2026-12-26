import type { QueryClient } from "@tanstack/react-query";
import type { Snapshot, Summary } from "../shared/pulse";

export interface PopoverView {
  kind: "summary" | "error";
  key: string;
  summary?: Summary;
  error?: string;
}

export interface AgentAutoSnapshot {
  inFlight: "auto" | "cancel" | null;
  trackedRunId: string | null;
  awaitingStart: boolean;
  displayedPopover: PopoverView | null;
  lastError: string | null;
}

interface AgentAutoRecord extends AgentAutoSnapshot {
  cancelAttemptedRunId: string | null;
}

const EMPTY_SNAPSHOT: AgentAutoSnapshot = {
  inFlight: null,
  trackedRunId: null,
  awaitingStart: false,
  displayedPopover: null,
  lastError: null,
};

export function snapshotKey(hostId: string, agentId: string) {
  return ["model-pulse", hostId, agentId] as const;
}

export function agentStoreKey(hostId: string, agentId: string) {
  return `${hostId}\0${agentId}`;
}

function errorMessage(error: unknown, fallback: string) {
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  if (typeof error === "string" && error.trim()) return error.trim();
  return fallback;
}

export class AutoPulseCoordinator {
  private readonly records = new Map<string, AgentAutoRecord>();
  private readonly listeners = new Map<string, Set<() => void>>();
  private readonly views = new Map<string, AgentAutoSnapshot>();
  private queryClient: QueryClient | null = null;

  setQueryClient(client: QueryClient | null) {
    this.queryClient = client;
  }

  private getOrCreate(key: string): AgentAutoRecord {
    let record = this.records.get(key);
    if (!record) {
      record = {
        inFlight: null,
        trackedRunId: null,
        awaitingStart: false,
        cancelAttemptedRunId: null,
        displayedPopover: null,
        lastError: null,
      };
      this.records.set(key, record);
    }
    return record;
  }

  private publish(key: string) {
    const record = this.records.get(key);
    if (!record) {
      this.views.delete(key);
    } else {
      this.views.set(key, {
        inFlight: record.inFlight,
        trackedRunId: record.trackedRunId,
        awaitingStart: record.awaitingStart,
        displayedPopover: record.displayedPopover,
        lastError: record.lastError,
      });
    }
    const group = this.listeners.get(key);
    if (!group) return;
    for (const listener of group) listener();
  }

  getState(hostId: string, agentId: string): AgentAutoSnapshot {
    const key = agentStoreKey(hostId, agentId);
    return this.views.get(key) ?? EMPTY_SNAPSHOT;
  }

  subscribe(hostId: string, agentId: string, listener: () => void): () => void {
    const key = agentStoreKey(hostId, agentId);
    let group = this.listeners.get(key);
    if (!group) {
      group = new Set();
      this.listeners.set(key, group);
    }
    group.add(listener);
    return () => {
      group?.delete(listener);
      if (group && group.size === 0) this.listeners.delete(key);
    };
  }

  /**
   * Reconciles a fresh Snapshot read against any tracked automatic run for this
   * (hostId, agentId). Updates pill tracking/error state only — never auto-opens
   * a popover.
   */
  reconcileSnapshot(hostId: string, agentId: string, snapshot: Snapshot) {
    const key = agentStoreKey(hostId, agentId);
    const record = this.records.get(key);
    // Ignore stale polls while an explicit auto start/cancel mutation is in flight.
    if (record?.inFlight) return;

    const active = snapshot.active;
    if (active?.automatic) {
      const target = record ?? this.getOrCreate(key);
      const changed =
        target.trackedRunId !== active.id
        || target.lastError !== null
        || target.cancelAttemptedRunId !== null;
      target.trackedRunId = active.id;
      target.lastError = null;
      target.cancelAttemptedRunId = null;
      if (changed) this.publish(key);
      return;
    }

    if (!record) return;

    if (!record.trackedRunId) {
      if (record.cancelAttemptedRunId !== null) {
        record.cancelAttemptedRunId = null;
      }
      return;
    }

    const finishedId = record.trackedRunId;
    const wasCancelAttempt = record.cancelAttemptedRunId === finishedId;
    record.trackedRunId = null;
    record.awaitingStart = false;
    record.cancelAttemptedRunId = null;

    const matched = snapshot.history.find((item) => item.id === finishedId);
    if (matched) {
      record.lastError = null;
    } else if (!wasCancelAttempt) {
      record.lastError = "后台检测未完成或已过期，请稍后重试。";
    }
    this.publish(key);
  }

  /**
   * Explicitly sets the popover view when the user clicks a finished/errored pill.
   */
  setDisplayedPopover(hostId: string, agentId: string, view: PopoverView) {
    const key = agentStoreKey(hostId, agentId);
    const record = this.getOrCreate(key);
    record.displayedPopover = view;
    this.publish(key);
  }

  clearLastError(hostId: string, agentId: string) {
    const key = agentStoreKey(hostId, agentId);
    const record = this.records.get(key);
    if (!record || record.lastError === null) return;
    record.lastError = null;
    this.publish(key);
  }

  /**
   * Starts an automatic background fingerprint run via pulse.auto.
   * Guards synchronously against duplicate requests, active auto runs,
   * active manual runs, pending manual mutations, and missing fingerprint engine
   * (including cold-cache /pulse invocations via readSnapshot).
   */
  async startAuto(options: {
    hostId: string;
    agentId: string;
    rpc: (input: { agentId: string }) => Promise<Snapshot>;
    readSnapshot?: (input: { agentId: string }) => Promise<Snapshot>;
    currentSnapshot?: Snapshot;
    queryClient?: QueryClient | null;
    onManualActive?: () => void;
    onInstallRequired?: () => void;
    now?: number;
  }): Promise<
    "started" | "skipped_busy" | "skipped_manual" | "skipped_running" | "skipped_install" | "error"
  > {
    const { hostId, agentId, rpc, readSnapshot, onManualActive, onInstallRequired } = options;
    const qc = options.queryClient ?? this.queryClient;
    const qKey = snapshotKey(hostId, agentId);
    const key = agentStoreKey(hostId, agentId);
    const record = this.getOrCreate(key);

    if (record.inFlight !== null) return "skipped_busy";
    if (record.trackedRunId !== null) return "skipped_running";

    if (qc && qc.isMutating({ mutationKey: qKey }) > 0) {
      return "skipped_busy";
    }

    const cached = options.currentSnapshot ?? qc?.getQueryData<Snapshot>(qKey);
    if (cached?.active) {
      if (!cached.active.automatic) {
        onManualActive?.();
        return "skipped_manual";
      }
      if (record.trackedRunId !== cached.active.id) {
        record.trackedRunId = cached.active.id;
        this.publish(key);
      }
      return "skipped_running";
    }
    if (cached && !cached.engine.active && onInstallRequired) {
      onInstallRequired();
      return "skipped_install";
    }

    let baseline = cached;
    const startWallMs = options.now ?? Date.now();

    record.inFlight = "auto";
    record.awaitingStart = true;
    record.cancelAttemptedRunId = null;
    record.lastError = null;
    record.displayedPopover = null;
    this.publish(key);

    if (qc) {
      await qc.cancelQueries({ queryKey: qKey });
    }

    try {
      // Cold-cache preflight: read snapshot first so /pulse can guide to install/manual panel
      // without triggering pulse.auto or leaving hanging loading state.
      if (!baseline && readSnapshot) {
        const fresh = await readSnapshot({ agentId });
        if (qc) {
          await qc.cancelQueries({ queryKey: qKey });
          qc.setQueryData(qKey, fresh);
        }
        baseline = fresh;
        if (fresh.active) {
          record.inFlight = null;
          record.awaitingStart = false;
          if (fresh.active.automatic) {
            record.trackedRunId = fresh.active.id;
            this.publish(key);
            return "skipped_running";
          }
          this.publish(key);
          onManualActive?.();
          return "skipped_manual";
        }
        if (!fresh.engine.active && onInstallRequired) {
          record.inFlight = null;
          record.awaitingStart = false;
          record.lastError = null;
          this.publish(key);
          onInstallRequired();
          return "skipped_install";
        }
      }

      const hasBaseline = baseline !== undefined;
      const baselineHistoryId = baseline?.history[0]?.id ?? null;

      const snapshot = await rpc({ agentId });
      if (qc) {
        await qc.cancelQueries({ queryKey: qKey });
        qc.setQueryData(qKey, snapshot);
      }
      record.inFlight = null;
      record.awaitingStart = false;

      if (snapshot.active) {
        if (snapshot.active.automatic) {
          record.trackedRunId = snapshot.active.id;
          record.lastError = null;
        } else {
          record.trackedRunId = null;
          onManualActive?.();
        }
      } else if (!snapshot.engine.active && onInstallRequired) {
        record.trackedRunId = null;
        record.lastError = null;
        this.publish(key);
        onInstallRequired();
        return "skipped_install";
      } else {
        record.trackedRunId = null;
        const newest = snapshot.history[0];
        const isFreshInstantAuto =
          !!newest?.automatic
          && (hasBaseline
            ? newest.id !== baselineHistoryId
            : newest.finishedAt >= startWallMs - 10_000);
        if (isFreshInstantAuto && newest) {
          record.lastError = null;
        } else {
          record.lastError = snapshot.engine.message || "本次后台检测未能启动，请检查指纹引擎状态后重试。";
        }
      }
      this.publish(key);
      return "started";
    } catch (error) {
      record.inFlight = null;
      record.awaitingStart = false;
      record.trackedRunId = null;
      record.lastError = errorMessage(error, "后台检测启动失败，请稍后重试。");
      this.publish(key);
      if (qc) void qc.invalidateQueries({ queryKey: qKey });
      return "error";
    }
  }

  /**
   * Cancels an active automatic run cleanly. If cancel fails or the server still
   * reports the run active, tracking is restored so the run is never orphaned.
   */
  async cancelAuto(options: {
    hostId: string;
    agentId: string;
    runId: string;
    rpc: (input: { agentId: string; runId: string }) => Promise<Snapshot>;
    queryClient?: QueryClient | null;
  }): Promise<"cancelled" | "skipped_busy" | "error"> {
    const { hostId, agentId, runId, rpc } = options;
    const qc = options.queryClient ?? this.queryClient;
    const qKey = snapshotKey(hostId, agentId);
    const key = agentStoreKey(hostId, agentId);
    const record = this.getOrCreate(key);

    if (record.inFlight !== null) return "skipped_busy";

    record.inFlight = "cancel";
    record.cancelAttemptedRunId = runId;
    record.trackedRunId = null;
    record.awaitingStart = false;
    this.publish(key);

    if (qc) {
      await qc.cancelQueries({ queryKey: qKey });
    }

    try {
      const snapshot = await rpc({ agentId, runId });
      if (qc) {
        await qc.cancelQueries({ queryKey: qKey });
        qc.setQueryData(qKey, snapshot);
        void qc.invalidateQueries({ queryKey: qKey });
      }
      record.inFlight = null;
      record.cancelAttemptedRunId = null;
      if (snapshot.active?.automatic) {
        record.trackedRunId = snapshot.active.id;
      }
      this.publish(key);
      return "cancelled";
    } catch (error) {
      record.inFlight = null;
      // Keep tracking the run so polling recovers if it is still running or finished.
      record.trackedRunId = runId;
      record.lastError = errorMessage(error, "取消后台检测失败，请刷新状态后重试。");
      this.publish(key);
      if (qc) void qc.invalidateQueries({ queryKey: qKey });
      return "error";
    }
  }

  reset() {
    this.records.clear();
    this.views.clear();
    this.listeners.clear();
    this.queryClient = null;
  }
}

export const autoCoordinator = new AutoPulseCoordinator();
