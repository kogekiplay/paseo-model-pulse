import { type PluginAgentPanelProps, useAgent } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState, type ComponentRef } from "react";
import { Text, View } from "react-native";
import { Configuration, EngineDetails, EngineInstallSection, type EngineInstallControl } from "./details";
import { History } from "./evidence";
import { localizeMessage, useEnglish } from "./locale";
import { usePulse } from "./pulse";
import { AutoRound, Round, Setup } from "./sampling";
import { Button, Notice, PanelStyle, useUi } from "./ui";

const pages = ["check", "history", "engine"] as const;
type Page = typeof pages[number];
type RoundNotice = "expired" | "cancelled" | null;

export function PulsePanel({ host, layout, params, theme, revision }: PluginAgentPanelProps) {
  const { agentId } = params;
  return (
    <PanelStyle theme={theme} compact={layout.compact}>
      <Panel key={JSON.stringify([host.id, agentId])} host={host} agentId={agentId} revision={revision} />
    </PanelStyle>
  );
}

function Panel({ host, agentId, revision }: {
  host: PluginAgentPanelProps["host"];
  agentId: string;
  revision: number;
}) {
  const ui = useUi();
  const english = useEnglish();
  const agent = useAgent(agentId, (item) => item.title);
  const pulse = usePulse(host.id, agentId, revision);
  const { data, error, loading, pending } = pulse;
  const active = data?.active;
  const [page, setPage] = useState<Page>("check");
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const previous = useRef(active);
  const [notice, setNotice] = useState<RoundNotice>(null);
  const [installReady, setInstallReady] = useState(false);
  const installRequested = useRef<{ cliVersion: string; sdkVersion: string } | null>(null);
  const installing = pending === "install" || data?.engine.state === "checking";
  const wasInstalling = useRef(installing);

  useEffect(() => {
    setPage("check");
  }, [revision]);

  useEffect(() => {
    const last = previous.current;
    previous.current = active;
    if (active) {
      setNotice(null);
      setInstallReady(false);
    }
    if (!last || !data || active) return;
    if (data.history.some((item) => item.id === last.id)) {
      setPage("history");
    } else {
      setNotice(last.expiresAt <= Date.now() ? "expired" : "cancelled");
    }
  }, [data, active]);

  useEffect(() => {
    const prev = wasInstalling.current;
    wasInstalling.current = installing;
    if (installing) {
      setInstallReady(false);
      return;
    }
    if (prev && installRequested.current) {
      const target = installRequested.current;
      installRequested.current = null;
      if (
        data?.engine.active
        && data.engine.active.cliVersion === target.cliVersion
        && data.engine.active.sdkVersion === target.sdkVersion
      ) {
        setInstallReady(true);
      }
    } else if (error) {
      installRequested.current = null;
    }
  }, [installing, error, data?.engine.active?.cliVersion, data?.engine.active?.sdkVersion]);

  useEffect(() => {
    scroll.current?.scrollTo({ y: 0, animated: false });
  }, [page, revision, active?.id, active?.question.id, error, pending === "score"]);

  const installControl: EngineInstallControl = {
    pending: pending === "install",
    disabled: pulse.stale || !!pending || pulse.auto.inFlight !== null,
    installed: installReady,
    onInstall() {
      const target = data?.engine.install;
      if (!target || pulse.stale || !!pending || pulse.auto.inFlight !== null || data?.engine.state === "checking") {
        return;
      }
      setInstallReady(false);
      installRequested.current = { cliVersion: target.cliVersion, sdkVersion: target.sdkVersion };
      pulse.install(target);
    },
  };

  function tabLabel(name: Page, historyCount: number) {
    if (name === "check") return english ? "Check" : "检测";
    if (name === "history") return english ? `History (${historyCount})` : `证据历史 (${historyCount})`;
    return english ? "Fingerprint engine" : "指纹引擎";
  }

  const noticeText = notice === "expired"
    ? (english ? "The previous round expired. Start a new check." : "上一轮已过期，请重新开始。")
    : notice === "cancelled"
      ? (english ? "The previous round was cancelled." : "上一轮已取消。")
      : "";

  const errorText = error
    ? (error.message
      ? localizeMessage(error.message, english)
      : (english ? "Failed to load. Please try again." : "读取失败，请重试。"))
    : "";

  return (
    <View style={{ flex: 1, minHeight: 0, backgroundColor: ui.colors.surface0 }}>
      <ScrollView
        ref={scroll}
        style={{ flex: 1 }}
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{
          width: "100%", maxWidth: 780, alignSelf: "center", padding: ui.padding,
          paddingBottom: ui.compact ? 36 : 24, gap: ui.compact ? 12 : 16,
        }}
      >
        <View style={ui.between}>
          <View style={{ flexGrow: 1, flexBasis: 140, minWidth: 0, gap: 4 }}>
            <Text accessibilityRole="header" style={[ui.title, { fontSize: ui.fontSize?.xl ?? 20, lineHeight: undefined }]}>
              {english ? "Model Pulse" : "模型检测"}
            </Text>
            <Text style={ui.label} numberOfLines={2} selectable>{host.label} · {agent || agentId}</Text>
          </View>
          <Button
            icon="RefreshCw"
            label={
              loading
                ? (english ? "Refreshing…" : "刷新中…")
                : error
                  ? (english ? "Retry refresh" : "重试刷新")
                  : (english ? "Refresh" : "刷新")
            }
            disabled={loading || !!pending}
            onPress={pulse.refresh}
          />
        </View>
        {error && (
          <Notice error>
            {errorText}
            {data && pulse.stale
              ? (english ? " Showing the last loaded state." : " 当前显示上次读取的内容。")
              : ""}
          </Notice>
        )}
        {!data && loading && (
          <Text style={ui.body} accessibilityLiveRegion="polite">
            {english ? "Loading configuration and check history…" : "正在读取配置与检测记录…"}
          </Text>
        )}
        {data && (
          <>
            <View style={ui.row} accessibilityRole="tablist">
              {pages.map((name) => (
                <Button
                  key={name}
                  role="tab"
                  label={tabLabel(name, data.history.length)}
                  selected={page === name}
                  onPress={() => setPage(name)}
                  expand
                />
              ))}
            </View>
            {/* Keep the local answer while inspecting history or checking the engine. */}
            <View style={{ gap: 12, display: page === "check" ? "flex" : "none" }}>
              {!!noticeText && <Text style={ui.body} accessibilityLiveRegion="polite">{noticeText}</Text>}
              {active ? (
                active.automatic ? (
                  <AutoRound key={active.id} active={active} current={data.route} pulse={pulse} />
                ) : (
                  <Round key={active.id} active={active} current={data.route} pulse={pulse} />
                )
              ) : (
                <>
                  {(!data.engine.active || installReady) && (
                    <EngineInstallSection
                      engine={data.engine}
                      control={installControl}
                      card
                      showMessage={!data.engine.active}
                    />
                  )}
                  <View style={ui.card}>
                    <Configuration
                      title={english ? "Current agent configuration" : "当前 Agent 配置"}
                      route={data.route}
                    />
                  </View>
                  <Setup pulse={pulse} agentId={agentId} engine={data.engine} />
                  {data.engine.active && !installReady && (data.engine.install || data.engine.state === "checking") && (
                    <EngineInstallSection
                      engine={data.engine}
                      control={installControl}
                      card
                      showMessage
                    />
                  )}
                </>
              )}
            </View>
            {page === "history" && <History key={data.history[0]?.id} history={data.history} />}
            {page === "engine" && (
              <EngineDetails
                engine={data.engine}
                locked={active?.engine}
                install={installControl}
              />
            )}
          </>
        )}
      </ScrollView>
    </View>
  );
}
