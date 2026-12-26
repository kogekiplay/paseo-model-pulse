import { ActivityIndicator, Text, View } from "react-native";
import type { EngineInfo, EngineStatus, Route } from "../shared/pulse";
import { localizeMessage, useEnglish } from "./locale";
import { Button, Field, Notice, useUi } from "./ui";

export function localTime(timestamp: number | null, english = true) {
  if (timestamp === null) return english ? "Unknown" : "未知";
  const date = new Date(timestamp);
  const two = (number: number) => String(number).padStart(2, "0");
  const day = [date.getFullYear(), two(date.getMonth() + 1), two(date.getDate())].join("-");
  return `${day} ${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`;
}

export function Configuration({ route, title }: { route: Route; title: string }) {
  const ui = useUi();
  const english = useEnglish();
  return (
    <View style={{ gap: 10 }}>
      <Text accessibilityRole="header" style={ui.title}>{title}</Text>
      <View style={ui.row}>
        <Field label={english ? "Requested model" : "请求模型"} value={route.model} />
        <Field label={english ? "Requested effort" : "请求推理档"} value={route.effort} />
      </View>
      <View style={ui.row}>
        <Field label={english ? "Runtime model" : "运行时模型"} value={route.runtimeModel} />
        <Field label={english ? "Runtime effort" : "运行时推理档"} value={route.runtimeEffort} />
      </View>
      <View style={[ui.row, ui.divider]}>
        <Field label={english ? "Provider" : "提供方"} value={route.provider} />
        <Field label={english ? "Service tier (configured)" : "服务等级（配置）"} value={route.tier} />
        <Field label={english ? "Mode" : "模式"} value={route.mode} />
      </View>
      {!!route.warnings.length && (
        <Notice>{route.warnings.map((note) => localizeMessage(note, english)).join(" ")}</Notice>
      )}
    </View>
  );
}

export function sameRoute(a: Route, b: Route) {
  return a.host === b.host && a.provider === b.provider && a.model === b.model &&
    a.effort === b.effort && a.mode === b.mode && a.tier === b.tier &&
    a.runtimeModel === b.runtimeModel && a.runtimeEffort === b.runtimeEffort &&
    a.warnings.length === b.warnings.length && a.warnings.every((note, i) => note === b.warnings[i]);
}

function engineStateLabel(state: EngineStatus["state"], english: boolean) {
  if (english) {
    switch (state) {
      case "checking": return "Checking";
      case "ready": return "Ready";
      case "fallback": return "Fallback";
      case "unavailable": return "Unavailable";
    }
  }
  switch (state) {
    case "checking": return "检测中";
    case "ready": return "已就绪";
    case "fallback": return "已回退";
    case "unavailable": return "暂不可用";
  }
}

export function versions(info: Pick<EngineInfo, "cliVersion" | "sdkVersion">) {
  return `CLI ${info.cliVersion} · SDK ${info.sdkVersion}`;
}

function isWaitingInstallConfirmation(engine: EngineStatus) {
  return !engine.active && !!engine.install && engine.state === "unavailable"
    && engine.message.trim() === "等待确认下载并安装指纹引擎。";
}

function isEngineFailure(engine: EngineStatus) {
  return /失败|错误|异常|failed|error/i.test(engine.message);
}

export function EngineLine({ engine }: { engine: EngineStatus }) {
  const ui = useUi();
  const english = useEnglish();
  const { state, active } = engine;
  const awaitingInstall = !active && !!engine.install && state === "unavailable" && !isEngineFailure(engine);
  const tone = {
    ready: ui.colors.statusSuccess,
    fallback: ui.colors.statusWarning,
    checking: ui.colors.accent,
    unavailable: awaitingInstall ? ui.colors.statusWarning : ui.colors.statusDanger,
  };
  const label = awaitingInstall
    ? (english ? "Not installed" : "未安装")
    : engineStateLabel(state, english);
  const suffix = active
    ? ` · ${versions(active)}`
    : state === "checking" || awaitingInstall
      ? ""
      : english
        ? (engine.install ? " · Not installed" : " · No version available")
        : (engine.install ? " · 未安装" : " · 暂无可用版本");
  return (
    <View style={ui.row}>
      <View style={{ backgroundColor: tone[state], width: 8, height: 8, borderRadius: 4 }} />
      <Text style={ui.body} accessibilityLiveRegion="polite">
        {english ? `Fingerprint engine · ${label}${suffix}` : `指纹引擎${label}${suffix}`}
      </Text>
    </View>
  );
}

export function VersionDetails({ info }: { info: EngineInfo }) {
  const ui = useUi();
  const english = useEnglish();
  return (
    <View style={{ gap: 6 }}>
      <Text style={ui.body} selectable>
        {english
          ? `${versions(info)} · ${info.models} ${info.models === 1 ? "model" : "models"}`
          : `${versions(info)} · ${info.models} 个模型`}
      </Text>
      <Text style={ui.label}>{english ? "Reference library SHA-256" : "参考库 SHA-256"}</Text>
      <Text style={[ui.body, { fontSize: ui.fontSize?.code ?? 13 }]} selectable>
        {info.referenceSha256}
      </Text>
    </View>
  );
}

export interface EngineInstallControl {
  pending: boolean;
  disabled: boolean;
  installed: boolean;
  onInstall: () => void;
}

export function EngineInstallSection({
  engine,
  control,
  card = false,
  showMessage = false,
}: {
  engine: EngineStatus;
  control: EngineInstallControl;
  card?: boolean;
  showMessage?: boolean;
}) {
  const ui = useUi();
  const english = useEnglish();
  const target = engine.install;
  const checking = engine.state === "checking" || control.pending;
  const showSuccess = control.installed && !checking && !!engine.active;

  if (!target && !checking && !showSuccess) return null;

  const localizedMessage = engine.message ? localizeMessage(engine.message, english) : "";
  const containerStyle = card ? ui.card : [ui.divider, { gap: 10 }];
  const showStatusNotice =
    showMessage
    && !checking
    && !!localizedMessage
    && !isWaitingInstallConfirmation(engine)
    && (engine.state === "unavailable" || engine.state === "fallback");

  return (
    <View style={containerStyle}>
      {showSuccess && (
        <Notice success>
          {english
            ? "Fingerprint engine is ready. Click the Model Pulse pill above the composer to start a check."
            : "指纹引擎已安装就绪。点击输入框上方的「模型检测」胶囊即可开始检测。"}
        </Notice>
      )}
      {(target || checking) && (
        <>
          <Text style={ui.title} accessibilityRole="header">
            {target
              ? (engine.active
                ? (english ? "Update fingerprint engine" : "更新指纹引擎")
                : (english ? "Install fingerprint engine" : "安装指纹引擎"))
              : (english ? "Checking fingerprint engine" : "正在准备指纹引擎")}
          </Text>
          {checking && (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <ActivityIndicator animating size={16} color={ui.colors.accent} />
              <Text style={[ui.body, { flexShrink: 1 }]} accessibilityLiveRegion="polite">
                {localizedMessage || (english
                  ? "Downloading, installing, and running local self-test…"
                  : "正在后台下载、安装并执行本机自检…")}
              </Text>
            </View>
          )}
          {target ? (
            <>
              <Text style={ui.body} selectable>
                {english
                  ? `Downloads and runs Dubias lmfpd@${target.cliVersion}, lmfpd-sdk@${target.sdkVersion}, and their locked dependencies from registry.npmjs.org. Requires standalone Node.js 25+ and npm 11.17+ on the host.`
                  : `将从 registry.npmjs.org 下载并运行 Dubias lmfpd@${target.cliVersion}、lmfpd-sdk@${target.sdkVersion} 及完整锁定依赖。主机需要独立的 Node.js 25+ 与 npm 11.17+。`}
              </Text>
              <Text style={ui.label}>
                {engine.active
                  ? (english
                    ? "Optional update — your verified local engine stays usable until you confirm. Installing does not send test prompts."
                    : "可选更新：未确认前当前已验证版本继续可用；安装不会发送检测题目。")
                  : (english
                    ? "Nothing is downloaded unless you confirm. You can leave this panel or choose Capability only instead. Installing does not send test prompts."
                    : "未确认前不会下载安装。可直接离开面板或选择「仅能力」检测；安装不会发送检测题目。")}
              </Text>
              {showStatusNotice && (
                <Notice error={engine.state === "unavailable" && isEngineFailure(engine)}>
                  {localizedMessage}
                </Notice>
              )}
              <Button
                primary
                icon="Download"
                label={
                  checking
                    ? (english ? "Installing…" : "正在安装…")
                    : (english ? "Download and install" : "下载并安装")
                }
                disabled={checking || control.disabled}
                onPress={control.onInstall}
              />
            </>
          ) : (
            <Text style={ui.label}>
              {english
                ? "Waiting for the local self-test to finish. The Model Pulse pill will update automatically."
                : "正在等待本机自检完成，结束后将自动同步胶囊状态。"}
            </Text>
          )}
        </>
      )}
    </View>
  );
}

export function EngineDetails({
  engine,
  locked,
  install,
}: {
  engine: EngineStatus;
  locked?: EngineInfo | null;
  install?: EngineInstallControl;
}) {
  const ui = useUi();
  const english = useEnglish();
  const localizedMessage = engine.message ? localizeMessage(engine.message, english) : "";
  const awaitingInstall = !engine.active && !!engine.install && engine.state === "unavailable" && !isEngineFailure(engine);
  const headingState = awaitingInstall
    ? (english ? "Not installed" : "未安装")
    : engineStateLabel(engine.state, english);
  return (
    <View style={ui.card}>
      <Text style={ui.title} accessibilityRole="header" accessibilityLiveRegion="polite">
        {english ? `Fingerprint engine · ${headingState}` : `指纹引擎 · ${headingState}`}
      </Text>
      {!!localizedMessage && <Text style={ui.body} selectable>{localizedMessage}</Text>}
      <Text style={ui.label}>
        {english
          ? `Last checked · ${localTime(engine.checkedAt, true)}`
          : `上次检查 · ${localTime(engine.checkedAt, false)}`}
      </Text>
      {engine.active ? (
        <View style={[ui.divider, { gap: 6 }]}>
          <Text style={ui.title} accessibilityRole="header">
            {english ? "Current version" : "当前版本"}
          </Text>
          <VersionDetails info={engine.active} />
        </View>
      ) : (
        (!engine.install && engine.state !== "checking") && (
          <Notice>
            {english
              ? "No verified version is available yet. You can run capability checks in the meantime."
              : "暂无可用版本，可先单独检测能力。"}
          </Notice>
        )
      )}
      {install && <EngineInstallSection engine={engine} control={install} />}
      {locked && (
        <View style={[ui.divider, { gap: 6 }]}>
          <Text style={ui.title} accessibilityRole="header">
            {english ? "Locked for active round" : "本轮锁定版本"}
          </Text>
          <VersionDetails info={locked} />
        </View>
      )}
      <Text style={ui.label}>
        {english
          ? "Each round uses one version from prompt generation through scoring. Updates or fallbacks take effect on the next round. When comparing fingerprints, verify the CLI version, SDK version, and reference SHA-256."
          : "每轮从出题到评分使用同一版本。更新或回退从下一轮生效。对照指纹时，请核对 CLI、SDK 和参考库哈希。"}
      </Text>
    </View>
  );
}
