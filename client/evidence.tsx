import { Icon } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { Ability, Active, Fingerprint, Snapshot, Summary } from "../shared/pulse";
import { Configuration, localTime, VersionDetails } from "./details";
import { localizeMessage, useEnglish } from "./locale";
import type { PendingAction } from "./pulse";
import { Field, Notice, useUi } from "./ui";

export const decisions = {
  scored: "已评分",
  partial: "样本不完整",
  unscorable: "样本不足以评分",
  not_model: "序列形态异常",
  unavailable: "评分不可用",
};

const decisionsEn: Record<Fingerprint["decision"], string> = {
  scored: "Scored",
  partial: "Incomplete sample",
  unscorable: "Not enough samples",
  not_model: "Unusual sequence",
  unavailable: "Scoring unavailable",
};

const trends = {
  insufficient: "建立基线中",
  stable: "未触发下降阈值",
  retest: "建议复测",
  decline: "疑似退化",
  incomparable: "本轮不可比较",
};

const trendsEn: Record<Ability["trend"], string> = {
  insufficient: "Building baseline",
  stable: "Within baseline",
  retest: "Retest recommended",
  decline: "Possible decline",
  incomparable: "Not comparable",
};

export const kinds = {
  fingerprint: "模型指纹",
  constraint: "约束遵循",
  logic: "逻辑推理",
  code: "代码推演",
};

const kindsEn: Record<Active["question"]["kind"], string> = {
  fingerprint: "Model fingerprint",
  constraint: "Constraint following",
  logic: "Logical reasoning",
  code: "Code tracing",
};

export const exclusions = {
  tool: "使用工具",
  timeout: "超时",
  rate_limit: "限流",
  invalid: "无效回答",
};

const exclusionsEn: Record<keyof typeof exclusions, string> = {
  tool: "Used tools",
  timeout: "Timed out",
  rate_limit: "Rate limited",
  invalid: "Invalid reply",
};

const statuses = { ...exclusions, correct: "答对", wrong: "答错" };
const statusesEn: Record<Ability["results"][number]["status"], string> = {
  ...exclusionsEn,
  correct: "Correct",
  wrong: "Incorrect",
};

export function kindLabel(kind: Active["question"]["kind"], english = false): string {
  return english ? kindsEn[kind] : kinds[kind];
}

export function exclusionLabel(key: keyof typeof exclusions, english = false): string {
  return english ? exclusionsEn[key] : exclusions[key];
}

function decisionLabel(decision: Fingerprint["decision"], english = false): string {
  return english ? decisionsEn[decision] : decisions[decision];
}

function statusLabel(status: Ability["results"][number]["status"], english = false): string {
  return english ? statusesEn[status] : statuses[status];
}

export function detectedModelName(fingerprint: Fingerprint): string | null {
  if (fingerprint.decision !== "scored" && fingerprint.decision !== "partial") {
    return null;
  }
  const best = fingerprint.top[0];
  if (!best) return null;
  const name = best.name?.trim();
  if (name) return name;
  const model = best.model?.trim();
  return model || null;
}

export function detectedModelId(fingerprint: Fingerprint): string | null {
  const display = detectedModelName(fingerprint);
  if (!display) return null;
  const model = fingerprint.top[0]?.model?.trim();
  if (!model || model.toLowerCase() === display.toLowerCase()) return null;
  return model;
}

export function fingerprintLabel(fingerprint: Fingerprint, english = false): string {
  const detected = detectedModelName(fingerprint);
  if (english) {
    if (fingerprint.decision === "scored") {
      return detected ? `Closest match: ${detected}` : "No close match";
    }
    if (fingerprint.decision === "partial") {
      return detected ? `Closest match: ${detected} (incomplete)` : "Incomplete sample";
    }
    return decisionsEn[fingerprint.decision];
  }
  if (fingerprint.decision === "scored") {
    return detected ? `最匹配 ${detected}` : "无匹配候选";
  }
  if (fingerprint.decision === "partial") {
    return detected ? `最匹配 ${detected}（样本不完整）` : "样本不完整";
  }
  return decisions[fingerprint.decision];
}

export function fingerprintConclusion(fingerprint: Fingerprint, english = false): string {
  const detected = detectedModelName(fingerprint);
  if (english) {
    if (fingerprint.decision === "scored") {
      return detected ? `Closest match · ${detected}` : "Scored · No close match";
    }
    if (fingerprint.decision === "partial") {
      return detected ? `Closest match · ${detected} (incomplete)` : "Incomplete sample · No match yet";
    }
    if (fingerprint.decision === "not_model") return "Unusual sequence · Unable to identify model";
    return decisionsEn[fingerprint.decision];
  }
  if (fingerprint.decision === "scored") {
    return detected ? `最匹配模型 · ${detected}` : "已评分 · 无匹配候选";
  }
  if (fingerprint.decision === "partial") {
    return detected ? `最匹配模型 · ${detected}（样本不完整）` : "样本不完整 · 暂无匹配候选";
  }
  if (fingerprint.decision === "not_model") return "序列形态异常 · 无法识别模型";
  return decisions[fingerprint.decision];
}

export function abilityLabel(ability: Ability, english = false): string {
  if (english) {
    return ability.trend === "stable" ? `${ability.correct}/3 correct` : trendsEn[ability.trend];
  }
  return ability.trend === "stable" ? `答对 ${ability.correct}/3` : trends[ability.trend];
}

export function summaryShortLabel(summary: Summary, english = false): string {
  if (summary.fingerprint) {
    const fp = fingerprintLabel(summary.fingerprint, english);
    if (summary.ability && ["decline", "retest"].includes(summary.ability.trend)) {
      return english
        ? `${fp} · Ability: ${abilityLabel(summary.ability, true)}`
        : `${fp} · 能力${abilityLabel(summary.ability, false)}`;
    }
    return fp;
  }
  if (summary.ability) return abilityLabel(summary.ability, english);
  return english ? "Check failed" : "检测失败";
}

export function summaryNotes(summary: Summary, english = false): string[] {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const item of [...(summary.fingerprint?.notes ?? []), ...summary.notes]) {
    const raw = item.trim();
    if (!raw) continue;
    const localized = localizeMessage(raw, english).trim();
    if (!localized || seen.has(localized)) continue;
    seen.add(localized);
    merged.push(localized);
  }
  return merged;
}

export function isTerminalErrorSummary(summary: Summary) {
  if (!summary.fingerprint && !summary.ability) return true;
  if (!summary.fingerprint) return false;
  return summary.fingerprint.decision === "unavailable"
    || summary.fingerprint.decision === "unscorable"
    || summary.fingerprint.decision === "not_model";
}

function normalizeVersion(value: string | undefined) {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

export function fingerprintVersionLabel(fingerprint: Fingerprint, english = false): string {
  const engine = fingerprint.engine;
  if (!engine) return english ? "Fingerprint version · Unknown" : "指纹版本 · 未知";
  const unknown = english ? "Unknown" : "未知";
  const cli = normalizeVersion(engine.cliVersion) ?? unknown;
  const sdk = normalizeVersion(engine.sdkVersion) ?? unknown;
  return english
    ? `Fingerprint version · CLI ${cli} · SDK ${sdk}`
    : `指纹版本 · CLI ${cli} · SDK ${sdk}`;
}

export function fingerprintBoundary(current: Fingerprint, previous: Fingerprint, english = false): string | null {
  const curr = current.engine ?? null;
  const prev = previous.engine ?? null;
  if (!curr && !prev) return null;
  if (!curr || !prev) {
    if (english) {
      return !prev
        ? "Version boundary: the earlier fingerprint record has no engine version (unknown), so version consistency cannot be confirmed."
        : "Version boundary: this fingerprint record has no engine version (unknown), so version consistency cannot be confirmed.";
    }
    return !prev
      ? "版本边界：较早指纹记录缺少引擎版本（未知），无法确认与本条一致。"
      : "版本边界：本条指纹记录缺少引擎版本（未知），无法确认与较早记录一致。";
  }
  const cliChanged = normalizeVersion(curr.cliVersion) !== normalizeVersion(prev.cliVersion);
  const sdkChanged = normalizeVersion(curr.sdkVersion) !== normalizeVersion(prev.sdkVersion);
  const refChanged = normalizeVersion(curr.referenceSha256) !== normalizeVersion(prev.referenceSha256);
  if (!cliChanged && !sdkChanged && !refChanged) return null;
  if (!cliChanged && !sdkChanged && refChanged) {
    return english
      ? "Version boundary: reference hash differs from the earlier fingerprint record (same CLI/SDK). Avoid comparing results across versions."
      : "版本边界：与较早指纹记录的参考库哈希不同（CLI/SDK 相同），跨版本结果不宜直接对比。";
  }
  if (english) {
    const changed = [
      cliChanged && "CLI version",
      sdkChanged && "SDK version",
      refChanged && "reference hash",
    ].filter(Boolean);
    return `Version boundary: ${changed.join(", ")} changed since the earlier fingerprint record. Avoid comparing results across versions.`;
  }
  const changed = [
    cliChanged && "CLI 版本",
    sdkChanged && "SDK 版本",
    refChanged && "参考库哈希",
  ].filter(Boolean);
  return `版本边界：与较早指纹记录的 ${changed.join("、")}不同，跨版本结果不宜直接对比。`;
}

export function historyBoundaries(history: Summary[], english = false): (string | null)[] {
  return history.map((summary, index) => {
    if (!summary.fingerprint) return null;
    for (let i = index + 1; i < history.length; i++) {
      const earlier = history[i].fingerprint;
      if (earlier) return fingerprintBoundary(summary.fingerprint, earlier, english);
    }
    return null;
  });
}

export function pillSummaryShort(summary: Summary, english = false): string {
  if (summary.fingerprint) {
    const detected = detectedModelName(summary.fingerprint);
    const { decision } = summary.fingerprint;
    if (english) {
      if (decision === "scored") return detected ?? "No match";
      if (decision === "partial") return detected ? `${detected} · Partial` : "Partial";
      if (decision === "unscorable") return "Unscorable";
      if (decision === "not_model") return "Unusual";
      return "Unavailable";
    }
    if (decision === "scored") return detected ?? "无候选";
    if (decision === "partial") return detected ? `${detected} · 不完整` : "不完整";
    if (decision === "unscorable") return "未评分";
    if (decision === "not_model") return "异常";
    return "不可用";
  }
  if (summary.ability) {
    if (english) {
      if (summary.ability.trend === "decline") return "Decline";
      if (summary.ability.trend === "retest") return "Retest";
      if (summary.ability.trend === "stable") return `${summary.ability.correct}/3`;
      if (summary.ability.trend === "insufficient") return "Baseline";
      return "Incomparable";
    }
    if (summary.ability.trend === "decline") return "疑退化";
    if (summary.ability.trend === "retest") return "需复测";
    if (summary.ability.trend === "stable") return `${summary.ability.correct}/3`;
    if (summary.ability.trend === "insufficient") return "建基线";
    return "不可比";
  }
  return english ? "Failed" : "失败";
}

export interface PillPresentation {
  label: string;
  title: string;
  disabled: boolean;
  loading: boolean;
  action: "start_auto" | "cancel_auto" | "open_panel" | "open_popover" | "none";
}

export function pillPresentation(
  data: Snapshot | undefined,
  error: unknown,
  pending?: PendingAction,
  lastError?: string | null,
  englishOrNow: boolean | number = false,
  nowArg?: number,
): PillPresentation {
  const english = typeof englishOrNow === "boolean" ? englishOrNow : false;
  const now = typeof englishOrNow === "number" ? englishOrNow : (nowArg ?? Date.now());
  const t = (zh: string, en: string) => (english ? en : zh);

  if (pending === "cancel") {
    return {
      label: t("取消中…", "Cancelling…"),
      title: t("正在取消当前模型检测", "Cancelling current Model Pulse check"),
      disabled: true,
      loading: true,
      action: "none",
    };
  }
  if (pending === "auto" || pending === "start") {
    return {
      label: t("准备中…", "Starting…"),
      title: t(
        "正在启动后台模型指纹检测（将发起 3 次独立请求）",
        "Starting background model fingerprint check (3 separate requests)",
      ),
      disabled: true,
      loading: true,
      action: "none",
    };
  }
  if (data?.active) {
    const active = data.active;
    if (active.automatic) {
      if (active.expiresAt <= now) {
        return {
          label: t("模型检测 · 过期", "Model Pulse · Expired"),
          title: t(
            "本轮后台检测已过期，点击取消并刷新状态",
            "This background check expired. Click to cancel and refresh.",
          ),
          disabled: false,
          loading: false,
          action: "cancel_auto",
        };
      }
      if (active.done >= active.total) {
        return {
          label: t("评分中…", "Scoring…"),
          title: t(
            "模型指纹样本已采集完成，正在评分；点击可取消本次检测",
            "Fingerprint samples collected, scoring now. Click to cancel.",
          ),
          disabled: false,
          loading: true,
          action: "cancel_auto",
        };
      }
      const stepNum = Math.min(active.done + 1, active.total);
      return {
        label: t(`检测中 ${stepNum}/${active.total}`, `Checking ${stepNum}/${active.total}`),
        title: t(
          `模型指纹检测进行中（${stepNum}/${active.total}），点击取消本次检测`,
          `Model fingerprint check in progress (${stepNum}/${active.total}). Click to cancel.`,
        ),
        disabled: false,
        loading: true,
        action: "cancel_auto",
      };
    }
    const shortProgress = pending === "score"
      ? t("评分", "Scoring")
      : active.expiresAt <= now
        ? t("过期", "Expired")
        : `${active.done + 1}/${active.total}`;
    const fullProgress = pending === "score"
      ? t("评分中…", "scoring…")
      : active.expiresAt <= now
        ? t("已过期", "expired")
        : t(`第 ${active.done + 1}/${active.total} 题`, `prompt ${active.done + 1}/${active.total}`);
    return {
      label: t(`模型检测 · ${shortProgress}`, `Model Pulse · ${shortProgress}`),
      title: t(
        `当前有手动检测进行中（${fullProgress}），点击打开模型检测面板`,
        `Manual check in progress (${fullProgress}). Click to open the Model Pulse panel.`,
      ),
      disabled: false,
      loading: pending === "score",
      action: "open_panel",
    };
  }
  if (!data) {
    if (error) {
      return {
        label: t("模型检测 · 失败", "Model Pulse · Failed"),
        title: t(
          "读取检测状态失败，点击查看原因、重试检测（3 次独立请求）或打开面板",
          "Failed to load Model Pulse status. Click to view details, retry (3 separate requests), or open panel.",
        ),
        disabled: false,
        loading: false,
        action: "open_popover",
      };
    }
    return {
      label: t("模型检测 · 加载", "Model Pulse · Loading"),
      title: t("正在读取当前会话的模型检测状态", "Loading Model Pulse status for this session"),
      disabled: true,
      loading: false,
      action: "none",
    };
  }
  if (lastError) {
    const localizedError = localizeMessage(lastError, english);
    return {
      label: t("模型检测 · 失败", "Model Pulse · Failed"),
      title: t(
        `上次后台检测失败：${localizedError}。点击查看原因或重试（将发起 3 次独立请求）`,
        `Last background check failed: ${localizedError}. Click to view details or retry (3 separate requests).`,
      ),
      disabled: false,
      loading: false,
      action: "open_popover",
    };
  }
  const last = data.history[0];
  if (last) {
    const compact = pillSummaryShort(last, english);
    const detected = last.fingerprint ? detectedModelName(last.fingerprint) : null;
    const detectedId = last.fingerprint ? detectedModelId(last.fingerprint) : null;
    const fullModel = detected
      ? (detectedId ? t(`${detected}（${detectedId}）`, `${detected} (${detectedId})`) : detected)
      : null;
    const abilitySuffix = last.fingerprint && last.ability && ["decline", "retest"].includes(last.ability.trend)
      ? t(`；能力${abilityLabel(last.ability, false)}`, `; Ability: ${abilityLabel(last.ability, true)}`)
      : "";
    if (last.fingerprint && fullModel) {
      const partialNote = last.fingerprint.decision === "partial" ? t("样本不完整，", "incomplete sample, ") : "";
      return {
        label: compact,
        title: t(
          `模型检测：${partialNote}最匹配模型 ${fullModel}${abilitySuffix}。点击查看上次结果或重新检测（将发起 3 次独立请求）`,
          `Model Pulse: ${partialNote}Closest match ${fullModel}${abilitySuffix}. Click to view details or retest (3 separate requests).`,
        ),
        disabled: false,
        loading: false,
        action: "open_popover",
      };
    }
    const full = last.fingerprint?.decision === "scored"
      ? t("已评分但无匹配候选模型", "Scored, no close match")
      : last.fingerprint?.decision === "partial"
        ? t("样本不完整且无候选模型", "Incomplete sample, no match")
        : summaryShortLabel(last, english);
    return {
      label: t(`模型检测 · ${compact}`, `Model Pulse · ${compact}`),
      title: t(
        `模型检测：${full}${abilitySuffix}。点击查看上次结果或重新检测（将发起 3 次独立请求）`,
        `Model Pulse: ${full}${abilitySuffix}. Click to view details or retest (3 separate requests).`,
      ),
      disabled: false,
      loading: false,
      action: "open_popover",
    };
  }
  if (!data.engine.active) {
    if (data.engine.state === "checking") {
      return {
        label: t("模型检测 · 准备中", "Model Pulse · Preparing"),
        title: t(
          "指纹引擎准备中，点击打开模型检测面板查看状态",
          "Preparing fingerprint engine. Click to open the Model Pulse panel.",
        ),
        disabled: false,
        loading: true,
        action: "open_panel",
      };
    }
    if (data.engine.install) {
      const { cliVersion, sdkVersion } = data.engine.install;
      return {
        label: t("模型检测 · 安装", "Model Pulse · Install"),
        title: t(
          `尚未安装指纹引擎（CLI ${cliVersion} · SDK ${sdkVersion}），点击打开模型检测面板确认安装`,
          `Fingerprint engine (CLI ${cliVersion}, SDK ${sdkVersion}) is not installed yet. Click to open the Model Pulse panel and confirm installation.`,
        ),
        disabled: false,
        loading: false,
        action: "open_panel",
      };
    }
    const rawMessage = data.engine.message.trim();
    const localizedMessage = rawMessage ? localizeMessage(rawMessage, english).trim() : "";
    const zhTitle = localizedMessage
      ? `${/[。！？.!?]$/.test(localizedMessage) ? localizedMessage : `${localizedMessage}。`}点击打开模型检测面板查看状态`
      : "指纹引擎暂不可用，点击打开模型检测面板查看状态";
    const enTitle = localizedMessage
      ? `${/[.!?]$/.test(localizedMessage) ? localizedMessage : `${localizedMessage}.`} Click to open the Model Pulse panel.`
      : "Fingerprint engine is currently unavailable. Click to open the Model Pulse panel.";
    return {
      label: t("模型检测 · 不可用", "Model Pulse · Unavailable"),
      title: t(zhTitle, enTitle),
      disabled: false,
      loading: false,
      action: "open_panel",
    };
  }
  return {
    label: t("模型检测", "Model Pulse"),
    title: t(
      "点击一键后台检测模型指纹（将发起 3 次独立请求）；输入 /pulse panel 打开手动与历史面板",
      "Run a background model fingerprint check (3 separate requests). Use /pulse panel for manual checks and history.",
    ),
    disabled: false,
    loading: false,
    action: "start_auto",
  };
}

function FingerprintEvidence({ result }: { result: Fingerprint }) {
  const ui = useUi();
  const english = useEnglish();
  const { decision, valid, notes, top, rank, confidence, target, engine, builtAt } = result;
  const ranked = decision === "scored" || decision === "partial";
  const calibrated = decision === "scored" && valid === 3 && top.length > 0 && confidence !== null;
  const localizedNotes = notes.map((note) => localizeMessage(note, english)).filter(Boolean);
  return (
    <View style={[ui.divider, { gap: 10 }]}>
      <Text style={ui.title} accessibilityRole="header">
        {english ? `Fingerprint · ${decisionLabel(decision, true)}` : `指纹 · ${decisionLabel(decision, false)}`}
      </Text>
      <View style={ui.row}>
        <Field label={english ? "Target model" : "目标模型"} value={target || (english ? "Unknown" : "未知")} />
        <Field
          label={english ? "Target rank" : "目标名次"}
          value={ranked && rank ? (english ? `#${rank}` : `第 ${rank} 名`) : (english ? "Unranked" : "无名次")}
        />
        <Field
          label={english ? "Valid samples" : "有效样本"}
          value={decision === "unavailable" ? (english ? "Unverified" : "未能核验") : `${valid} / 3`}
        />
      </View>
      {ranked && top.length > 0 && (
        <View style={{ gap: 6 }}>
          <Text style={ui.label}>{english ? "Reference candidates" : "参考库候选"}</Text>
          {top.map(({ name, model }, index) => (
            <Text key={model} style={ui.body} selectable>
              {index + 1}. {name || model}{name && name !== model ? ` · ${model}` : ""}
            </Text>
          ))}
        </View>
      )}
      <Text style={ui.body}>
        {english
          ? `Top-match confidence · ${calibrated ? `${(confidence * 100).toFixed(1)}%` : "Not available"}`
          : `首选库内置信度 · ${calibrated ? `${(confidence * 100).toFixed(1)}%` : "未提供"}`}
      </Text>
      {ranked && (
        <Text style={ui.label}>
          {english
            ? "Confidence describes how closely the top match fits this reference library. Retest with the same configuration and engine version; a single rank cannot confirm model identity or capability changes."
            : "置信度只描述首选在本轮参考库内的匹配程度。请用同一配置与同一版本复测，单轮名次无法确认模型身份或能力变化。"}
        </Text>
      )}
      {decision === "unavailable" && (
        <Text style={ui.label}>
          {english
            ? "Fingerprint scoring failed for this round. Check the current version in Fingerprint engine and retest once ready."
            : "本轮指纹评分失败。可在「指纹引擎」查看当前版本，待引擎就绪后复测。"}
        </Text>
      )}
      {decision === "not_model" && (
        <Text style={ui.label}>
          {english
            ? "The returned number sequences diverged from reference samples, so no model rank could be assigned."
            : "回答的数字排列偏离参考样本，本轮无法给出模型名次。"}
        </Text>
      )}
      {!!localizedNotes.length && <Notice>{localizedNotes.join(" ")}</Notice>}
      {engine ? (
        <VersionDetails info={engine} />
      ) : (
        <Text style={ui.label}>
          {english
            ? "Engine version and reference hash unavailable for this round"
            : "本轮引擎版本与参考库哈希未知"}
        </Text>
      )}
      <Text style={ui.label} selectable>
        {english ? `Reference built · ${builtAt || "Unknown"}` : `参考库构建时间 · ${builtAt || "未知"}`}
      </Text>
    </View>
  );
}

function AbilityEvidence({ result }: { result: Ability }) {
  const ui = useUi();
  const english = useEnglish();
  const { baseline, baselineRounds, notes, valid, correct, results, version, seed, trend } = result;
  const localizedNotes = notes.map((note) => localizeMessage(note, english)).filter(Boolean);
  return (
    <View style={[ui.divider, { gap: 10 }]}>
      <Text style={ui.title} accessibilityRole="header">
        {english ? `Ability · ${trendsEn[trend]}` : `能力 · ${trends[trend]}`}
      </Text>
      <Text style={ui.body}>
        {english
          ? `Valid ${valid} / 3 · Correct ${correct} · Excluded ${3 - valid}`
          : `有效 ${valid} / 3 题 · 答对 ${correct} 题 · 排除 ${3 - valid} 题`}
      </Text>
      <View style={ui.row}>
        {results.map(({ kind, status }) => (
          <Field key={kind} label={kindLabel(kind, english)} value={statusLabel(status, english)} />
        ))}
      </View>
      {trend !== "incomparable" && (
        <Text style={ui.body}>
          {english
            ? `Baseline (same config) · ${baseline === null ? `${baselineRounds} / 3 rounds collected` : `avg ${baseline.toFixed(2)} / 3 correct`}`
            : `同配置基线 · ${baseline === null ? `已采集 ${baselineRounds} / 3 轮` : `平均答对 ${baseline.toFixed(2)} / 3 题`}`}
        </Text>
      )}
      <Text style={ui.label}>
        {english ? `Suite ${version} · Seed ${seed}` : `题组 ${version} · 种子 ${seed}`}
      </Text>
      {!!localizedNotes.length && <Text style={ui.body}>{localizedNotes.join(" ")}</Text>}
      {version === "short-v1" && (
        <Text style={ui.label}>
          {english
            ? "The first 3 complete comparable rounds with the same host, channel, configuration, and suite establish the baseline. Scoring at least 1 below the mean recommends a retest; two consecutive rounds below threshold indicate a possible decline."
            : "同主机、同渠道、同配置、同题组的前 3 个完整可比轮次建立基线。比均值少答对至少 1 题时建议复测，连续两轮达到阈值才提示疑似退化。"}
        </Text>
      )}
    </View>
  );
}

function Entry({ summary, expanded, toggle }: {
  summary: Summary;
  expanded: boolean;
  toggle: () => void;
}) {
  const ui = useUi();
  const english = useEnglish();
  const { fingerprint, ability, notes, route, channel, finishedAt, automatic } = summary;
  const heading = fingerprint
    ? fingerprintLabel(fingerprint, english)
    : ability
      ? (english ? `Ability · ${abilityLabel(ability, true)}` : `能力 · ${abilityLabel(ability, false)}`)
      : (english ? "Check incomplete" : "检测未完成");
  const details = english
    ? [
        `Requested model · ${route.model || "Unknown"}`,
        fingerprint && ability ? `Ability · ${abilityLabel(ability, true)}` : null,
      ].filter(Boolean).join(" · ")
    : [
        `请求模型 · ${route.model || "未知"}`,
        fingerprint && ability ? `能力 · ${abilityLabel(ability, false)}` : null,
      ].filter(Boolean).join("　");
  const channelLabel = english
    ? (automatic ? (channel ? `Auto · ${channel}` : "Auto") : (channel || "No channel"))
    : (automatic ? (channel ? `后台自动 · ${channel}` : "后台自动") : (channel || "未填渠道"));
  const timeLabel = localTime(finishedAt);
  const toggleLabel = english
    ? `${heading}, ${timeLabel}, ${channelLabel}`
    : `${heading}，${timeLabel}，${channelLabel}`;
  const toggleHint = english
    ? (expanded ? "Collapse check details" : "Expand check details")
    : (expanded ? "收起本轮证据详情" : "展开本轮证据详情");
  const localizedNotes = notes.map((note) => localizeMessage(note, english)).filter(Boolean);
  return (
    <View style={ui.card}>
      <Pressable
        role="button"
        accessibilityRole="button"
        accessibilityLabel={toggleLabel}
        accessibilityHint={toggleHint}
        accessibilityState={{ expanded }}
        aria-label={toggleLabel}
        aria-expanded={expanded}
        onPress={toggle}
        style={({ pressed }) => ({ opacity: pressed ? 0.75 : 1, gap: 5, minHeight: 44 })}
      >
        <View style={ui.between}>
          <Text style={ui.label}>{timeLabel} · {channelLabel}</Text>
          <Icon name={expanded ? "ChevronUp" : "ChevronDown"} size={18} color={ui.colors.foregroundMuted} />
        </View>
        <Text style={ui.title}>{heading}</Text>
        <Text style={ui.body}>{details}</Text>
        {fingerprint && <Text style={ui.label}>{fingerprintVersionLabel(fingerprint, english)}</Text>}
      </Pressable>
      {expanded && (
        <>
          {!!localizedNotes.length && (
            <Notice error={isTerminalErrorSummary(summary)}>{localizedNotes.join(" ")}</Notice>
          )}
          {fingerprint && <FingerprintEvidence result={fingerprint} />}
          {ability && <AbilityEvidence result={ability} />}
          <View style={ui.divider}>
            <Configuration route={route} title={english ? "Configuration during check" : "采样时的配置"} />
          </View>
        </>
      )}
    </View>
  );
}

function VersionBoundary({ message }: { message: string }) {
  const ui = useUi();
  return (
    <View
      style={{
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 8,
        backgroundColor: ui.colors.surface2,
        borderLeftWidth: 3,
        borderLeftColor: ui.colors.statusWarning,
      }}
    >
      <Text style={[ui.label, { color: ui.colors.foreground }]} selectable>
        {message}
      </Text>
    </View>
  );
}

export function History({ history }: { history: Summary[] }) {
  const ui = useUi();
  const english = useEnglish();
  const [expanded, setExpanded] = useState<string | null>(history[0]?.id ?? null);
  if (!history.length) {
    return (
      <Text style={ui.body}>
        {english
          ? "No history for this agent yet. Click Model Pulse, run /pulse, or finish a manual check to view results here."
          : "当前 Agent 暂无记录。点击「模型检测」按钮、输入 /pulse 或完成手动采样后，可在这里查看本轮证据。"}
      </Text>
    );
  }
  const boundaries = historyBoundaries(history, english);
  return (
    <View style={{ gap: 12 }}>
      {history.map((summary, index) => (
        <View key={summary.id} style={{ gap: 12 }}>
          <Entry
            summary={summary}
            expanded={expanded === summary.id}
            toggle={() => setExpanded(expanded === summary.id ? null : summary.id)}
          />
          {boundaries[index] && <VersionBoundary message={boundaries[index]} />}
        </View>
      ))}
    </View>
  );
}
