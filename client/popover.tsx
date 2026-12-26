import {
  type PluginComposerPillPopoverProps,
  useWorkspaceLayout,
} from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { Text, useWindowDimensions, View } from "react-native";
import type { Active, Fingerprint, Snapshot, Summary } from "../shared/pulse";
import type { PopoverView } from "./auto";
import { localTime } from "./details";
import {
  abilityLabel,
  detectedModelId,
  fingerprintConclusion,
  isTerminalErrorSummary,
  summaryNotes,
} from "./evidence";
import { localizeMessage, useEnglish } from "./locale";
import { useAutoActions, useSnapshot } from "./pulse";
import { Button, Field, Notice, PanelStyle, useUi } from "./ui";

const panelId = "pulse";

/** Numeric height cap for narrow bottom sheets so the fixed footer stays inside the viewport. */
export function compactPopoverMaxHeight(viewportHeight: number): number {
  if (!Number.isFinite(viewportHeight) || viewportHeight <= 0) return 260;
  return Math.max(140, Math.min(360, Math.floor(viewportHeight * 0.42) - 80));
}

export type PopoverMode =
  | { kind: "active_auto"; active: Active; title: string; subtitle: string }
  | { kind: "error"; message: string; title: string; subtitle: string }
  | { kind: "summary"; summary: Summary; title: string; subtitle: string }
  | { kind: "empty"; title: string; subtitle: string };

function summarySubtitle(summary: Summary, english: boolean): string {
  const time = localTime(summary.finishedAt);
  if (english) {
    const mode = summary.automatic ? "Auto" : "Manual";
    const model = summary.route.model || "Unknown";
    return `${time} · ${mode} · Requested ${model}`;
  }
  const mode = summary.automatic ? "自动" : "手动";
  const model = summary.route.model || "未知";
  return `${time} · ${mode} · 请求 ${model}`;
}

export function resolvePopoverMode(options: {
  hostLabel: string;
  data: Snapshot | undefined;
  displayed: PopoverView | null;
  lastError: string | null;
  readError: unknown;
  english?: boolean;
}): PopoverMode {
  const { hostLabel, data, displayed, lastError, readError, english = false } = options;
  const active = data?.active ?? null;
  if (active?.automatic) {
    return {
      kind: "active_auto",
      active,
      title: english ? "Checking in background" : "后台检测进行中",
      subtitle: english ? `${hostLabel} · Background auto` : `${hostLabel} · 后台自动`,
    };
  }
  if (displayed?.kind === "error") {
    const raw = displayed.error || "后台检测未能完成，请稍后重试。";
    return {
      kind: "error",
      message: localizeMessage(raw, english),
      title: english ? "Model Pulse failed" : "模型检测未能完成",
      subtitle: hostLabel,
    };
  }
  if (displayed?.kind === "summary" && displayed.summary) {
    const s = displayed.summary;
    return {
      kind: "summary",
      summary: s,
      title: s.fingerprint
        ? (english ? "Model fingerprint result" : "模型指纹检测结果")
        : (english ? "Model Pulse result" : "模型检测结果"),
      subtitle: summarySubtitle(s, english),
    };
  }
  const fallbackError =
    lastError
    || (readError instanceof Error ? readError.message.trim() : readError ? String(readError).trim() : "");
  if (fallbackError) {
    return {
      kind: "error",
      message: localizeMessage(fallbackError, english),
      title: english ? "Model Pulse failed" : "模型检测未能完成",
      subtitle: hostLabel,
    };
  }
  const latest = data?.history[0];
  if (latest) {
    return {
      kind: "summary",
      summary: latest,
      title: latest.fingerprint
        ? (english ? "Model fingerprint result" : "模型指纹检测结果")
        : (english ? "Model Pulse result" : "模型检测结果"),
      subtitle: summarySubtitle(latest, english),
    };
  }
  return {
    kind: "empty",
    title: english ? "Model Pulse" : "模型检测",
    subtitle: hostLabel,
  };
}

function fallbackReason(fingerprint: Fingerprint, english: boolean): string | null {
  if (fingerprint.decision === "unavailable") {
    return english
      ? "Fingerprint scoring was unavailable for this round. Open View details to check the fingerprint engine."
      : "本轮指纹评分不可用，请点击「查看详情」检查引擎状态。";
  }
  if (fingerprint.decision === "not_model") {
    return english
      ? "Number sequences deviated from reference samples; no closest match could be identified."
      : "回答数字序列偏离参考样本，本轮无法识别最匹配模型。";
  }
  if (fingerprint.decision === "unscorable") {
    return english
      ? "Not enough valid samples to score the fingerprint."
      : "有效样本不足以完成指纹评分。";
  }
  return null;
}

function SummaryContent({ summary, english }: { summary: Summary; english: boolean }) {
  const ui = useUi();
  const { fingerprint, ability } = summary;
  const notes = summaryNotes(summary).map((note) => localizeMessage(note, english));
  const hasError = isTerminalErrorSummary(summary);
  const calibrated = fingerprint
    ? fingerprint.decision === "scored" && fingerprint.valid === 3 && fingerprint.top.length > 0 && fingerprint.confidence !== null
    : false;
  const matchedId = fingerprint ? detectedModelId(fingerprint) : null;
  const reason = notes.length > 0
    ? notes.join(" ")
    : fingerprint
      ? fallbackReason(fingerprint, english)
      : !ability
        ? (english ? "This background check did not produce a valid score." : "本轮后台检测未能产出有效评分结果。")
        : null;

  return (
    <View style={{ gap: 10 }}>
      {fingerprint && (
        <View style={{ gap: 8 }}>
          <View style={{ gap: 2 }}>
            <Text style={[ui.title, { flexShrink: 1 }]} accessibilityLiveRegion="polite" selectable>
              {fingerprintConclusion(fingerprint, english)}
            </Text>
            {matchedId && (
              <Text style={[ui.label, { flexShrink: 1 }]} selectable>
                {english ? `Candidate ID · ${matchedId}` : `候选标识 · ${matchedId}`}
              </Text>
            )}
          </View>
          <View style={ui.row}>
            <Field
              label={english ? "Valid samples" : "有效样本"}
              value={
                fingerprint.decision === "unavailable"
                  ? (english ? "Unverified" : "未能核验")
                  : `${fingerprint.valid} / 3`
              }
            />
            <Field
              label={english ? "Top-match confidence" : "首选置信度"}
              value={
                calibrated && fingerprint.confidence !== null
                  ? `${(fingerprint.confidence * 100).toFixed(1)}%`
                  : (english ? "Unavailable" : "未提供")
              }
            />
          </View>
        </View>
      )}
      {ability && (
        <View style={fingerprint ? ui.divider : undefined}>
          <Text style={ui.body}>
            {english
              ? `Ability: ${abilityLabel(ability, true)} (valid ${ability.valid}/3 · correct ${ability.correct})`
              : `能力：${abilityLabel(ability, false)}（有效 ${ability.valid}/3 · 答对 ${ability.correct} 题）`}
          </Text>
        </View>
      )}
      {!!reason && <Notice error={hasError}>{reason}</Notice>}
    </View>
  );
}

function PopoverBody({
  host,
  workspaceId,
  agentId,
  close,
}: Pick<PluginComposerPillPopoverProps, "host" | "workspaceId" | "agentId" | "close">) {
  const ui = useUi();
  const english = useEnglish();
  const { height: viewportHeight } = useWindowDimensions();
  const workspaceLayout = useWorkspaceLayout(workspaceId);
  const { data, error, auto, pending } = useSnapshot(host.id, agentId);
  const { startAuto, cancelAuto } = useAutoActions(host.id, agentId);

  const mode = resolvePopoverMode({
    hostLabel: host.label,
    data,
    displayed: auto.displayedPopover,
    lastError: auto.lastError,
    readError: error,
    english,
  });

  const busy = pending === "auto" || pending === "cancel" || pending === "start" || !!data?.active;
  const needsInstall = !!data && !data.engine.active && !!data.engine.install;
  const pad = ui.compact ? 12 : 14;
  const maxHeight = ui.compact ? compactPopoverMaxHeight(viewportHeight) : 440;
  const compactHeaderText =
    mode.kind === "summary" ? mode.subtitle : `${mode.title} · ${mode.subtitle}`;

  function openDetails() {
    close();
    workspaceLayout.open({ panelId, params: { agentId } });
  }

  function runRetest() {
    close();
    if (data && !data.engine.active) {
      workspaceLayout.open({ panelId, params: { agentId } });
      return;
    }
    void startAuto(data, () => workspaceLayout.open({ panelId, params: { agentId } }));
  }

  function cancelRunning() {
    if (mode.kind !== "active_auto") return;
    close();
    void cancelAuto(mode.active.id);
  }

  const primaryLabel = needsInstall
    ? (english ? "Install engine" : "安装指纹引擎")
    : mode.kind === "error"
      ? (english ? "Retry (3 reqs)" : "重试检测（3次）")
      : mode.kind === "empty"
        ? (english ? "Start check (3 reqs)" : "开始检测（3次）")
        : (english ? "Retest (3 reqs)" : "重新检测（3次）");

  const primaryA11y = needsInstall
    ? (english
      ? "Open Model Pulse panel to review and confirm fingerprint engine installation"
      : "打开模型检测面板以确认并安装指纹引擎")
    : (english
      ? `${primaryLabel}, sends 3 isolated requests`
      : `${primaryLabel}，将发起 3 次独立请求`);

  const localizedEngineMessage = data?.engine.message
    ? localizeMessage(data.engine.message, english)
    : "";

  return (
    <View
      style={{
        flexShrink: 1,
        minHeight: 0,
        maxHeight,
        minWidth: ui.compact ? undefined : 280,
        overflow: "hidden",
        backgroundColor: ui.colors.surface0,
      }}
    >
      <View
        style={{
          flexShrink: 0,
          paddingHorizontal: pad,
          paddingTop: ui.compact ? 4 : pad,
          paddingBottom: ui.compact ? 6 : 8,
          borderBottomColor: ui.colors.border,
          borderBottomWidth: 1,
          gap: ui.compact ? 0 : 2,
        }}
      >
        {ui.compact ? (
          <Text style={ui.label} numberOfLines={1} selectable>
            {compactHeaderText}
          </Text>
        ) : (
          <>
            <Text accessibilityRole="header" style={ui.title} numberOfLines={1}>
              {mode.title}
            </Text>
            <Text style={ui.label} numberOfLines={1} selectable>
              {mode.subtitle}
            </Text>
          </>
        )}
      </View>

      <ScrollView
        style={{ flexGrow: 0, flexShrink: 1, minHeight: 0 }}
        contentContainerStyle={{
          paddingHorizontal: pad,
          paddingVertical: ui.compact ? 8 : pad,
          gap: ui.compact ? 8 : 10,
        }}
      >
        {mode.kind === "active_auto" ? (
          <View style={{ gap: 6 }}>
            <Text style={ui.title}>
              {mode.active.done >= mode.active.total
                ? (english ? "Scoring…" : "正在评分…")
                : (english
                  ? `Checking ${Math.min(mode.active.done + 1, mode.active.total)}/${mode.active.total}`
                  : `检测中 ${Math.min(mode.active.done + 1, mode.active.total)}/${mode.active.total}`)}
            </Text>
            <Text style={ui.body}>
              {english
                ? "After 3 isolated background requests finish, the pill above the composer will display the detected model name."
                : "后台 3 次独立请求完成后，输入框上方按钮将直接显示检测出的模型名。"}
            </Text>
          </View>
        ) : mode.kind === "error" ? (
          <View style={{ gap: 8 }}>
            <Notice error>{mode.message}</Notice>
            {!!localizedEngineMessage && localizedEngineMessage !== mode.message && (
              <Text style={ui.label} selectable>{localizedEngineMessage}</Text>
            )}
          </View>
        ) : mode.kind === "summary" ? (
          <SummaryContent summary={mode.summary} english={english} />
        ) : needsInstall ? (
          <Text style={ui.body}>
            {english
              ? "Fingerprint engine is not installed yet. Open View details to review and confirm installation."
              : "指纹引擎尚未安装，请点击「查看详情」确认并安装锁定版本。"}
          </Text>
        ) : (
          <Text style={ui.body}>
            {english
              ? "No records yet. Start a background fingerprint check below."
              : "暂无记录，点击下方开始一轮后台指纹检测。"}
          </Text>
        )}
      </ScrollView>

      <View
        style={{
          flexShrink: 0,
          paddingHorizontal: pad,
          paddingVertical: ui.compact ? 8 : pad,
          paddingTop: ui.compact ? 8 : 10,
          borderTopColor: ui.colors.border,
          borderTopWidth: 1,
          backgroundColor: ui.colors.surface0,
        }}
      >
        <View style={ui.row}>
          {mode.kind === "active_auto" ? (
            <Button
              primary
              label={english ? "Cancel check" : "取消检测"}
              disabled={pending === "cancel"}
              onPress={cancelRunning}
              expand
            />
          ) : (
            <Button
              primary
              label={primaryLabel}
              accessibilityLabel={primaryA11y}
              disabled={needsInstall ? false : busy}
              onPress={needsInstall ? openDetails : runRetest}
              expand
            />
          )}
          <Button label={english ? "View details" : "查看详情"} onPress={openDetails} />
          <Button label={english ? "Close" : "关闭"} onPress={close} />
        </View>
      </View>
    </View>
  );
}

export function PulseResultPopover(props: PluginComposerPillPopoverProps) {
  return (
    <PanelStyle theme={props.theme} compact={props.layout.compact}>
      <PopoverBody
        host={props.host}
        workspaceId={props.workspaceId}
        agentId={props.agentId}
        close={props.close}
      />
    </PanelStyle>
  );
}
