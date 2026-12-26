import { useRpc } from "@getpaseo/plugin/client";
import { useMutation, useMutationState, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { AppState } from "react-native";
import {
  type Active,
  type InstallInput,
  type Snapshot,
  type StartInput,
  type SubmitInput,
  autoRpc,
  cancelRpc,
  installRpc,
  snapshotRpc,
  startRpc,
  submitRpc,
} from "../shared/pulse";
import {
  type AgentAutoSnapshot,
  autoCoordinator,
  snapshotKey,
} from "./auto";

function step(active: Active | null | undefined) {
  return active ? `${active.id}:${active.question.id}` : "";
}

type Action = "start" | "submit" | "score" | "cancel" | "install";
export type PendingAction = Action | "auto";
type Operation = {
  action: Action;
  step: string;
  request: () => Promise<Snapshot>;
};

export const AUTO_REFRESH_MS = 1_500;
export const AUTO_ERROR_RETRY_MS = 3_000;
export const AUTO_ERROR_BACKOFF_MS = 8_000;
export const AUTO_ERROR_RECOVERY_MS = 30_000;
export const MAX_AUTO_ERROR_RETRIES = 6;
export const CHECKING_REFRESH_MS = 2_000;
export const IDLE_REFRESH_MS = 60_000;

export function snapshotQueryPolicy(
  panelActive: boolean,
  trackingAuto: boolean,
  autoExpired = false,
  trackingEngine = false,
) {
  const keepAlive = (trackingAuto && !autoExpired) || trackingEngine;
  return {
    staleTime: panelActive || keepAlive ? 0 : 30_000,
    refetchIntervalInBackground: keepAlive,
    refetchOnWindowFocus: keepAlive ? ("always" as const) : false,
    refetchOnReconnect: keepAlive ? ("always" as const) : false,
  };
}

export function snapshotRefreshInterval(
  panelActive: boolean,
  state: { status: string; error: unknown; data: Snapshot | undefined },
  mutating: boolean,
  trackingAuto = false,
  autoErrorStreak = 0,
  now = Date.now(),
): number | false {
  if (mutating) return false;
  const activeAuto = state.data?.active?.automatic ? state.data.active : null;
  const autoActive = trackingAuto || !!activeAuto;
  if (autoActive) {
    if (activeAuto && activeAuto.expiresAt <= now) {
      return false;
    }
    if (state.error) {
      if (autoErrorStreak >= MAX_AUTO_ERROR_RETRIES) return AUTO_ERROR_RECOVERY_MS;
      return autoErrorStreak <= 2 ? AUTO_ERROR_RETRY_MS : AUTO_ERROR_BACKOFF_MS;
    }
    return AUTO_REFRESH_MS;
  }
  const engineChecking = state.data?.engine.state === "checking";
  if (engineChecking && !state.data?.active) {
    if (state.error) {
      if (autoErrorStreak >= MAX_AUTO_ERROR_RETRIES) return false;
      return AUTO_ERROR_BACKOFF_MS;
    }
    return CHECKING_REFRESH_MS;
  }
  if (!panelActive || state.error || state.status !== "success" || !state.data) {
    return false;
  }
  if (state.data.active) return false;
  return IDLE_REFRESH_MS;
}

export function useAutoState(hostId: string, agentId: string): AgentAutoSnapshot {
  const subscribe = useCallback(
    (listener: () => void) => autoCoordinator.subscribe(hostId, agentId, listener),
    [hostId, agentId],
  );
  const getSnapshot = useCallback(
    () => autoCoordinator.getState(hostId, agentId),
    [hostId, agentId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useAutoActions(hostId: string, agentId: string) {
  const client = useQueryClient();
  const auto = useRpc(autoRpc);
  const cancel = useRpc(cancelRpc);
  const read = useRpc(snapshotRpc);

  useEffect(() => {
    autoCoordinator.setQueryClient(client);
  }, [client]);

  const startAuto = useCallback(
    (currentSnapshot?: Snapshot, onManualActive?: () => void, onInstallRequired?: () => void) =>
      autoCoordinator.startAuto({
        hostId,
        agentId,
        rpc: auto,
        readSnapshot: read,
        currentSnapshot,
        queryClient: client,
        onManualActive,
        onInstallRequired,
      }),
    [hostId, agentId, auto, read, client],
  );

  const cancelAuto = useCallback(
    (runId: string) =>
      autoCoordinator.cancelAuto({
        hostId,
        agentId,
        runId,
        rpc: cancel,
        queryClient: client,
      }),
    [hostId, agentId, cancel, client],
  );

  return { startAuto, cancelAuto };
}

export function useSnapshot(hostId: string, agentId: string, revision?: number) {
  const client = useQueryClient();
  const read = useRpc(snapshotRpc);
  const queryKey = snapshotKey(hostId, agentId);
  const panelActive = revision !== undefined;
  const auto = useAutoState(hostId, agentId);
  const trackingAuto = auto.trackedRunId !== null || auto.awaitingStart;
  const autoErrorStreakRef = useRef(0);

  useEffect(() => {
    autoCoordinator.setQueryClient(client);
  }, [client]);

  const cachedSnapshot = client.getQueryData<Snapshot>(queryKey);
  const cachedActive = cachedSnapshot?.active;
  const autoExpired = !!cachedActive?.automatic && cachedActive.expiresAt <= Date.now();
  const trackingEngine = cachedSnapshot?.engine.state === "checking";

  useEffect(() => {
    autoErrorStreakRef.current = 0;
  }, [hostId, agentId, trackingAuto, trackingEngine]);

  // Scoring may outlive a panel. A reopened panel and its pill share the same operation.
  const operations = useMutationState({
    filters: { mutationKey: queryKey, status: "pending" },
    select: (mutation) => {
      const { action, step } = mutation.state.variables as Operation;
      return { action, step };
    },
  });
  const mutating = operations.length > 0 || auto.inFlight !== null;
  const queryPolicy = snapshotQueryPolicy(panelActive, trackingAuto, autoExpired, trackingEngine);
  const query = useQuery({
    queryKey,
    queryFn: async ({ signal }) => {
      try {
        const snapshot = await read({ agentId });
        autoErrorStreakRef.current = 0;
        if (!signal?.aborted) {
          autoCoordinator.reconcileSnapshot(hostId, agentId, snapshot);
        }
        return snapshot;
      } catch (err) {
        if (!signal?.aborted) {
          autoErrorStreakRef.current += 1;
        }
        throw err;
      }
    },
    ...queryPolicy,
    refetchInterval: ({ state }) =>
      snapshotRefreshInterval(panelActive, state, mutating, trackingAuto, autoErrorStreakRef.current),
    retry: false,
    networkMode: "always",
  });
  const { refetch } = query;
  const previousRevision = useRef(revision);
  useEffect(() => {
    if (previousRevision.current !== revision) {
      previousRevision.current = revision;
      void refetch({ cancelRefetch: false });
    }
  }, [revision, refetch]);

  // Explicitly recover via read-only snapshot refetch when app/tab returns to foreground during a tracked auto run.
  useEffect(() => {
    if (!queryPolicy.refetchIntervalInBackground) return;
    if (typeof AppState?.addEventListener !== "function") return;
    const subscription = AppState.addEventListener("change", (nextState) => {
      if (nextState === "active") {
        void refetch({ cancelRefetch: false });
      }
    });
    return () => subscription?.remove();
  }, [queryPolicy.refetchIntervalInBackground, refetch]);

  // A mounted pill also needs to drop expired progress when the panel is closed.
  const expiresAt = query.data?.active?.expiresAt;
  useEffect(() => {
    if (!expiresAt) return;
    const timer = setTimeout(() => {
      void refetch({ cancelRefetch: false });
    }, Math.max(0, expiresAt - Date.now() + 250));
    return () => clearTimeout(timer);
  }, [expiresAt, refetch]);

  const current = step(query.data?.active);
  const manualPending = operations.filter((operation) => operation.step === current).pop()?.action;
  const pending: PendingAction | undefined =
    auto.inFlight === "cancel"
      ? "cancel"
      : auto.inFlight === "auto"
        ? "auto"
        : manualPending;

  return {
    data: query.data,
    error: query.error,
    loading: query.isFetching,
    refetch,
    pending,
    auto,
  };
}

export function usePulse(hostId: string, agentId: string, revision: number) {
  const query = useSnapshot(hostId, agentId, revision);
  const client = useQueryClient();
  const queryKey = snapshotKey(hostId, agentId);
  const start = useRpc(startRpc);
  const submit = useRpc(submitRpc);
  const cancel = useRpc(cancelRpc);
  const installEngine = useRpc(installRpc);
  const current = step(query.data?.active);
  function isCurrent(expected: string) {
    const cached = client.getQueryData<Snapshot>(queryKey);
    return !!cached && step(cached.active) === expected;
  }

  const update = useMutation({
    mutationKey: queryKey,
    mutationFn: ({ request }: Operation) => request(),
    networkMode: "always",
    retry: false,
    gcTime: 0,
    async onSuccess(snapshot, operation) {
      if (!isCurrent(operation.step)) return;
      // Ignore older reads still in flight, including a pill remount during scoring.
      await client.cancelQueries({ queryKey });
      if (!isCurrent(operation.step)) return;
      client.setQueryData(queryKey, snapshot);
      // Cancellation can return the configuration captured at the start of the round.
      if (operation.action === "cancel") void client.invalidateQueries({ queryKey });
    },
    onError(_error, operation) {
      if (isCurrent(operation.step)) return client.invalidateQueries({ queryKey });
    },
  });

  function run(action: Action, request: Operation["request"]) {
    if (query.auto.inFlight !== null) return;
    const cached = client.getQueryState<Snapshot>(queryKey);
    if (!cached?.data || step(cached.data.active) !== current) return;
    // A press can arrive from the previous render after a refresh or a route change.
    if (action !== "cancel" && (
      cached.data !== query.data || cached.status !== "success" || cached.fetchStatus !== "idle"
    )) return;
    const busy = client.isMutating({
      mutationKey: queryKey,
      predicate(mutation) {
        const other = mutation.state.variables as Operation;
        if (other.step !== current) return false;
        return action !== "cancel" || other.action === "score" || other.action === "install";
      },
    });
    if (!busy) update.mutate({ action, request, step: current }, { onSuccess: update.reset });
  }

  return {
    data: query.data,
    error: query.error ?? (update.variables?.step === current ? update.error : null),
    stale: !!query.error || query.loading,
    loading: query.loading,
    pending: query.pending,
    auto: query.auto,
    refresh() {
      update.reset();
      void query.refetch({ cancelRefetch: false });
    },
    install(target?: Pick<InstallInput, "cliVersion" | "sdkVersion">) {
      const available = query.data?.engine.install;
      const resolved = target ?? available;
      if (
        !resolved
        || !available
        || resolved.cliVersion !== available.cliVersion
        || resolved.sdkVersion !== available.sdkVersion
        || query.data?.engine.state === "checking"
        || query.auto.inFlight !== null
      ) {
        return;
      }
      autoCoordinator.clearLastError(hostId, agentId);
      run("install", () => installEngine({
        agentId,
        cliVersion: resolved.cliVersion,
        sdkVersion: resolved.sdkVersion,
        confirmed: true,
      }));
    },
    start(options: Omit<StartInput, "agentId">) {
      if (current || query.auto.inFlight !== null || (options.fingerprint && !query.data?.engine.active)) return;
      autoCoordinator.clearLastError(hostId, agentId);
      run("start", () => start({ agentId, ...options }));
    },
    submit(active: Active, status: SubmitInput["status"], text: string) {
      if (active.automatic || step(active) !== current || active.expiresAt <= Date.now()) return;
      const last = active.done + 1 === active.total;
      run(last ? "score" : "submit", () => submit({
        agentId,
        runId: active.id,
        questionId: active.question.id,
        status,
        text: status === "answer" ? text : "",
      }));
    },
    cancel(runId: string) {
      const active = query.data?.active;
      if (!active || runId !== active.id) return;
      if (active.automatic) {
        void autoCoordinator.cancelAuto({
          hostId,
          agentId,
          runId,
          rpc: cancel,
          queryClient: client,
        });
        return;
      }
      run("cancel", () => cancel({ agentId, runId }));
    },
  };
}

export type Pulse = ReturnType<typeof usePulse>;
