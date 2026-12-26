import { copyText, TextInput } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { ActivityIndicator, Text, View } from "react-native";
import { startRpc, type Active, type EngineStatus, type Route, type SubmitInput } from "../shared/pulse";
import { Configuration, EngineLine, localTime, sameRoute, versions } from "./details";
import { exclusionLabel, kindLabel } from "./evidence";
import { useEnglish } from "./locale";
import type { Pulse } from "./pulse";
import { Button, Notice, useUi } from "./ui";

const modes = [
  { id: "fingerprint", fingerprint: true, ability: false },
  { id: "ability", fingerprint: false, ability: true },
  { id: "both", fingerprint: true, ability: true },
] as const;

type Mode = typeof modes[number];

function modeLabel(mode: Mode, english: boolean) {
  if (mode.id === "fingerprint") return english ? "Fingerprint only" : "仅指纹";
  if (mode.id === "ability") return english ? "Capability only" : "仅能力";
  return english ? "Both" : "两项都测";
}

function samplingInstructions(english: boolean) {
  return english
    ? "Start a fresh empty session for each prompt with the same route and settings. Send only the prompt with tools disabled, then paste the full response."
    : "每题新开一个空白会话，保持渠道和配置一致。只发送原题，禁用工具，再粘贴完整回答。";
}

export function Setup({ pulse, agentId, engine }: {
  pulse: Pulse;
  agentId: string;
  engine: EngineStatus;
}) {
  const ui = useUi();
  const english = useEnglish();
  const [mode, setMode] = useState<Mode>(modes[0]);
  const [channel, setChannel] = useState("");
  const { fingerprint, ability } = mode;
  const unavailable = fingerprint && !engine.active;
  const request = startRpc.input.safeParse({ agentId, fingerprint, ability, channel });
  const starting = pulse.pending === "start" || pulse.pending === "auto";
  const busy = starting || pulse.pending === "install";
  const instructions = samplingInstructions(english);
  return (
    <View style={ui.card}>
      <Text style={ui.title} accessibilityRole="header">
        {english ? "Manual sampling" : "手动采样"}
      </Text>
      <View
        style={ui.row}
        accessibilityRole="radiogroup"
        accessibilityLabel={english ? "Check type" : "检测项目"}
      >
        {modes.map((option) => (
          <Button
            key={option.id}
            label={modeLabel(option, english)}
            role="radio"
            selected={mode.id === option.id}
            disabled={busy || (option.fingerprint && !engine.active)}
            onPress={() => setMode(option)}
            expand
          />
        ))}
      </View>
      <EngineLine engine={engine} />
      {unavailable && (
        <Notice>
          {engine.install
            ? (english
              ? "Fingerprint checks require an installed engine. Choose Capability only, or use Download and install above."
              : "指纹检测需要先安装引擎。可先选「仅能力」，或在上方点击「下载并安装」。")
            : (english
              ? "Fingerprint checks require an available engine. Choose Capability only, or refresh later to check engine status."
              : "指纹检测需要可用版本。可先选「仅能力」，或稍后刷新查看引擎状态。")}
        </Notice>
      )}
      <View style={{ gap: 6 }}>
        <Text style={ui.body}>{english ? "Channel label (optional)" : "渠道代号（选填）"}</Text>
        <TextInput
          accessibilityLabel={english ? "Channel label, optional" : "渠道代号，选填"}
          value={channel}
          onChangeText={setChannel}
          placeholder={english ? "e.g. direct-A" : "例如 直连-A"}
          placeholderTextColor={ui.colors.foregroundMuted}
          style={ui.input}
          editable={!busy}
          autoCorrect={false}
          autoCapitalize="none"
        />
        {!request.success && (
          <Notice error>
            {english
              ? "Use up to 24 characters: letters, numbers, Chinese characters, hyphens, or underscores."
              : "请使用 24 字以内的中文、字母、数字、短横线或下划线。"}
          </Notice>
        )}
        <Text style={ui.label}>
          {english
            ? "Use the same label for the same route to group history. Leaving this blank excludes this round from your capability baseline. Do not enter keys or URLs."
            : "同一接入渠道请用同一代号，方便区分历史。留空时本轮不计入能力基线。请勿填写密钥或网址。"}
        </Text>
      </View>
      <View style={[ui.divider, { gap: 6 }]}>
        <Text style={[ui.body, { fontWeight: "600" }]} accessibilityLiveRegion="polite">
          {english
            ? `Estimated manual requests: ${ability && fingerprint ? 6 : 3} · 3 prompts per check`
            : `预计手动请求 ${ability && fingerprint ? 6 : 3} 次 · 每项 3 题`}
        </Text>
        <Text style={ui.body}>
          {english
            ? `The plugin only generates prompts and scores responses. ${instructions}`
            : `插件只出题和评分。${instructions}`}
        </Text>
      </View>
      <Button
        primary
        label={
          starting
            ? (english ? "Preparing prompts…" : "正在准备题目…")
            : (english ? "Start check" : "开始检测")
        }
        disabled={busy || pulse.stale || unavailable || !request.success}
        onPress={() => {
          if (request.success) pulse.start({ fingerprint, ability, channel: request.data.channel });
        }}
      />
    </View>
  );
}

function Prompt({ question, disabled }: { question: Active["question"]; disabled: boolean }) {
  const ui = useUi();
  const english = useEnglish();
  const [copy, setCopy] = useState<"idle" | "pending" | "done" | "failed">("idle");
  async function copyPrompt() {
    setCopy("pending");
    try {
      await copyText(question.prompt);
      setCopy("done");
    } catch {
      setCopy("failed");
    }
  }
  return (
    <View style={{ gap: 8 }}>
      <View style={ui.between}>
        <Text style={ui.title} accessibilityRole="header">{kindLabel(question.kind, english)}</Text>
        <Button
          label={
            copy === "done"
              ? (english ? "Prompt copied" : "已复制题目")
              : (english ? "Copy prompt" : "复制题目")
          }
          icon={copy === "done" ? "Check" : "Copy"}
          onPress={copyPrompt}
          disabled={disabled || copy === "pending"}
        />
      </View>
      <View style={{ backgroundColor: ui.colors.surface0, borderRadius: 9, padding: 12 }}>
        <Text style={[ui.body, { fontSize: ui.fontSize?.content ?? ui.size }]} selectable>
          {question.prompt}
        </Text>
      </View>
      {copy === "failed" && (
        <Notice>
          {english
            ? "Copy failed. Select the prompt text and use system copy."
            : "复制失败，请长按或选中题面，使用系统复制。"}
        </Notice>
      )}
    </View>
  );
}

type Status = SubmitInput["status"];
const options: Status[] = ["answer", "tool", "timeout", "rate_limit", "invalid"];

function Answer({ active, pulse }: { active: Active; pulse: Pulse }) {
  const ui = useUi();
  const english = useEnglish();
  const [answer, setAnswer] = useState("");
  const [status, setStatus] = useState<Status>("answer");
  const excluded = status !== "answer";
  const tooLong = answer.length > 16_000;
  const disabled = !!pulse.pending || pulse.stale;
  const last = active.done + 1 === active.total;
  const submitLabel = pulse.pending === "submit"
    ? (english ? "Submitting…" : "正在提交…")
    : english
      ? (excluded
        ? (last ? "Exclude and score" : "Exclude and continue")
        : (last ? "Submit and score" : "Submit and continue"))
      : `${excluded ? "排除本题" : "提交回答"}并${last ? "评分" : "继续"}`;
  return (
    <>
      <Prompt question={active.question} disabled={disabled} />
      <View style={{ gap: 8 }}>
        <Text style={ui.body}>{english ? "Response" : "本题回答"}</Text>
        <TextInput
          multiline
          accessibilityLabel={english ? "Paste the full response for this prompt" : "粘贴本题的完整回答"}
          value={excluded ? "" : answer}
          onChangeText={setAnswer}
          editable={!excluded && !pulse.pending}
          placeholder={
            excluded
              ? (english ? "Exception selected — only the reason will be submitted" : "已选择异常，仅提交原因")
              : (english ? "Paste the raw model response with original formatting" : "粘贴模型原文，保留格式")
          }
          placeholderTextColor={ui.colors.foregroundMuted}
          autoCapitalize="none"
          autoCorrect={false}
          style={[ui.input, { height: ui.size * 7, textAlignVertical: "top" }]}
        />
        {!excluded && tooLong && (
          <Notice error>
            {english
              ? "Response exceeds 16,000 characters. Check what you pasted or mark it as invalid."
              : "回答超过 16,000 字符，请检查粘贴内容或标记为无效。"}
          </Notice>
        )}
      </View>
      <View style={{ gap: 6 }}>
        <Text style={ui.label}>
          {english
            ? "Select a reason if tools were used, the request timed out, was rate-limited, or the response is invalid. Excluded samples are recorded but not counted as wrong."
            : "使用工具、超时、限流或样本无效时请选择原因。异常样本只记录原因，不计为答错。"}
        </Text>
        <View
          style={ui.row}
          accessibilityRole="radiogroup"
          accessibilityLabel={english ? "Sample status" : "样本状态"}
        >
          {options.map((option) => (
            <Button
              key={option}
              label={option === "answer" ? (english ? "Normal answer" : "正常回答") : exclusionLabel(option, english)}
              role="radio"
              selected={status === option}
              disabled={!!pulse.pending}
              onPress={() => setStatus(option)}
            />
          ))}
        </View>
      </View>
      <Button
        primary
        label={submitLabel}
        onPress={() => pulse.submit(active, status, answer)}
        disabled={disabled || (!excluded && (tooLong || !answer.trim()))}
      />
    </>
  );
}

export function AutoRound({ pulse, active, current }: { pulse: Pulse; active: Active; current: Route }) {
  const ui = useUi();
  const english = useEnglish();
  const { pending } = pulse;
  const { done, total, expiresAt, route, engine } = active;
  const expired = expiresAt <= Date.now();
  const scoring = done >= total;
  const stepNum = Math.min(done + 1, total);
  const changed = !sameRoute(route, current);
  return (
    <>
      <View style={ui.card}>
        <View style={ui.between}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 1 }}>
            {!expired && <ActivityIndicator animating size={16} color={ui.colors.accent} />}
            <Text style={[ui.title, { flexShrink: 1 }]} accessibilityRole="header" accessibilityLiveRegion="polite">
              {scoring
                ? (english ? "Checking · Scoring…" : "后台自动检测 · 正在评分…")
                : (english ? `Checking · ${stepNum} / ${total}` : `后台自动检测中 · ${stepNum} / ${total}`)}
            </Text>
          </View>
          <Button
            label={
              pending === "cancel"
                ? (english ? "Cancelling…" : "正在取消…")
                : (english ? "Cancel round" : "取消本轮")
            }
            disabled={pending === "cancel"}
            onPress={() => pulse.cancel(active.id)}
          />
        </View>
        <View
          accessibilityRole="progressbar"
          accessibilityLabel={english ? "Background check progress" : "后台检测进度"}
          accessibilityValue={{ min: 0, max: total, now: Math.min(done, total) }}
          style={{ flexDirection: "row", gap: 5 }}
        >
          {Array.from({ length: total }, (_, i) => (
            <View
              key={i}
              style={{
                flex: 1,
                height: 5,
                borderRadius: 3,
                backgroundColor: i < done ? ui.colors.accent : ui.colors.border,
              }}
            />
          ))}
        </View>
        <Text style={ui.body}>
          {scoring
            ? (english
              ? "All 3 independent fingerprint responses were collected. Scoring on the host and saving the result."
              : "3 次独立指纹请求已采集完成，正在主机评分并保存结果。")
            : (english
              ? "Running 3 independent background requests to collect fingerprint samples. When finished, the pill shows the closest match directly. You can cancel at any time."
              : "正在后台执行 3 次独立请求采集指纹样本，完成后按钮将直接显示检测出的模型名，也可随时取消。")}
        </Text>
        <Text style={ui.label}>
          {english
            ? `Background · Expires ${localTime(expiresAt, true)}`
            : `后台自动 · 截止 ${localTime(expiresAt, false)}`}
        </Text>
        {engine && (
          <Text style={ui.body} selectable>
            {english ? `Locked for this round · ${versions(engine)}` : `本轮锁定 · ${versions(engine)}`}
          </Text>
        )}
        {changed && (
          <Notice>
            {english
              ? "Current configuration differs from when this round started, so samples are not comparable. Cancel and start a new check."
              : "当前配置与开始时不同，本轮样本不可比。可取消后重新检测。"}
          </Notice>
        )}
        {expired && (
          <Notice>
            {english
              ? "This round has expired. Cancel or refresh to start again."
              : "本轮已过期，请取消或刷新后重新检测。"}
          </Notice>
        )}
      </View>
      <View style={ui.card}>
        <Configuration title={english ? "Configuration at round start" : "本轮开始时的配置"} route={route} />
      </View>
      {changed && (
        <View style={ui.card}>
          <Configuration title={english ? "Current configuration" : "当前配置"} route={current} />
        </View>
      )}
    </>
  );
}

export function Round({ pulse, active, current }: { pulse: Pulse; active: Active; current: Route }) {
  const ui = useUi();
  const english = useEnglish();
  const { pending } = pulse;
  const { done, total, expiresAt, route, engine } = active;
  const expired = expiresAt <= Date.now();
  const scoring = pending === "score";
  const submitted = scoring ? total : done;
  const changed = !sameRoute(route, current);
  const instructions = samplingInstructions(english);
  return (
    <>
      <View style={ui.card}>
        <View style={ui.between}>
          <Text style={ui.title} accessibilityRole="header" accessibilityLiveRegion="polite">
            {scoring
              ? (english ? "Scoring…" : "正在评分…")
              : (english ? `Prompt ${done + 1} / ${total}` : `第 ${done + 1} / ${total} 题`)}
          </Text>
          <Button
            label={
              pending === "cancel"
                ? (english ? "Cancelling…" : "正在取消…")
                : (english ? "Cancel round" : "取消本轮")
            }
            disabled={pending === "cancel" || pending === "submit"}
            onPress={() => pulse.cancel(active.id)}
          />
        </View>
        <View
          accessibilityRole="progressbar"
          accessibilityLabel={english ? "Submitted prompts" : "已提交题数"}
          accessibilityValue={{ min: 0, max: total, now: submitted }}
          style={{ flexDirection: "row", gap: 5 }}
        >
          {Array.from({ length: total }, (_, i) => (
            <View key={i} style={{ flex: 1, height: 5, borderRadius: 3, backgroundColor: i < submitted ? ui.colors.accent : ui.colors.border }} />
          ))}
        </View>
        <Text style={ui.label}>
          {english
            ? `${active.channel || "No channel"} · Expires ${localTime(expiresAt, true)}`
            : `${active.channel || "未填渠道"} · 截止 ${localTime(expiresAt, false)}`}
        </Text>
        {engine && (
          <Text style={ui.body} selectable>
            {english ? `Locked for this round · ${versions(engine)}` : `本轮锁定 · ${versions(engine)}`}
          </Text>
        )}
        {changed && (
          <Notice>
            {english
              ? "Current configuration differs from when this round started, so samples are not comparable. Cancel this round, verify settings, and retest."
              : "当前配置与开始时不同，本轮样本不可比。建议取消本轮，核对后重测。"}
          </Notice>
        )}
        {expired && (
          <Notice>
            {english
              ? "This round has expired. Refresh to start a new check."
              : "本轮已过期，请刷新后重新开始。"}
          </Notice>
        )}
        {scoring && (
          <Text style={ui.body}>
            {english
              ? "Scoring on the host and saving the summary. You can review the evidence once complete."
              : "正在主机上评分并保存摘要，完成后可查看本轮证据。"}
          </Text>
        )}
        <View style={{ gap: 12, display: expired || scoring || pending === "cancel" ? "none" : "flex" }}>
          <Text style={ui.label}>{instructions}</Text>
          <Answer key={active.question.id} active={active} pulse={pulse} />
        </View>
      </View>
      <View style={ui.card}>
        <Configuration title={english ? "Configuration at round start" : "本轮开始时的配置"} route={route} />
      </View>
      {changed && (
        <View style={ui.card}>
          <Configuration title={english ? "Current configuration" : "当前配置"} route={current} />
        </View>
      )}
    </>
  );
}
