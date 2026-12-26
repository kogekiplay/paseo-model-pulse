import {
  type PluginClientContext,
  type PluginComposerPillItemProps,
  type PluginIconProps,
  type PluginWorkspaceLayout,
  useWorkspaceLayout,
} from "@getpaseo/plugin/client";
import { ComposerPill } from "@getpaseo/plugin/client/ui";
import { ActivityIndicator, View } from "react-native";
import { autoCoordinator } from "./client/auto";
import { pillPresentation } from "./client/evidence";
import { localizeMessage, pluginMessages, useEnglish } from "./client/locale";
import { PulsePanel } from "./client/panel";
import { PulseResultPopover } from "./client/popover";
import { useAutoActions, useSnapshot } from "./client/pulse";
import { autoRpc, snapshotRpc } from "./shared/pulse";

const panelId = "pulse";

/** Stable module-level spinner icon for ComposerPill; preserves exact icon box size without remounting. */
export function PulseLoadingIcon({ size, color }: PluginIconProps) {
  return (
    <View
      style={{
        width: size,
        height: size,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <ActivityIndicator animating size={size} color={color} />
    </View>
  );
}

function openPulse(workspaceLayout: PluginWorkspaceLayout, agentId: string) {
  workspaceLayout.open({ panelId, params: { agentId } });
}

function readErrorText(error: unknown, english: boolean) {
  const raw = error instanceof Error && error.message.trim()
    ? error.message.trim()
    : typeof error === "string" && error.trim()
      ? error.trim()
      : "读取模型检测状态失败，请重试。";
  return localizeMessage(raw, english);
}

function PulsePill({ host, workspaceId, agentId, openPopover }: PluginComposerPillItemProps) {
  const english = useEnglish();
  const workspaceLayout = useWorkspaceLayout(workspaceId);
  const { data, error, pending, auto } = useSnapshot(host.id, agentId);
  const { startAuto, cancelAuto } = useAutoActions(host.id, agentId);
  const localizedError = auto.lastError ? localizeMessage(auto.lastError, english) : null;
  const pill = pillPresentation(data, error, pending, localizedError, english);

  function handlePress() {
    if (pill.disabled || pill.action === "none") return;
    if (pill.action === "start_auto") {
      if (data && !data.engine.active) {
        openPulse(workspaceLayout, agentId);
        return;
      }
      void startAuto(data, () => openPulse(workspaceLayout, agentId));
      return;
    }
    if (pill.action === "cancel_auto") {
      const runId = data?.active?.id;
      if (runId) void cancelAuto(runId);
      return;
    }
    if (pill.action === "open_panel") {
      openPulse(workspaceLayout, agentId);
      return;
    }
    if (pill.action === "open_popover") {
      if (!data && error) {
        autoCoordinator.setDisplayedPopover(host.id, agentId, {
          kind: "error",
          key: `read:${host.id}:${agentId}`,
          error: readErrorText(error, english),
        });
      } else if (auto.lastError) {
        autoCoordinator.setDisplayedPopover(host.id, agentId, {
          kind: "error",
          key: `last-error:${host.id}:${agentId}`,
          error: auto.lastError,
        });
      } else if (data?.history[0]) {
        autoCoordinator.setDisplayedPopover(host.id, agentId, {
          kind: "summary",
          key: data.history[0].id,
          summary: data.history[0],
        });
      }
      openPopover(PulseResultPopover);
    }
  }

  return (
    <ComposerPill
      icon={pill.loading ? PulseLoadingIcon : "Activity"}
      label={pill.label}
      title={pill.title}
      disabled={pill.disabled}
      onPress={handlePress}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  const removePanel = client.addAgentPanel({
    id: panelId,
    title: pluginMessages.message("title"),
    icon: "Activity",
    Component: PulsePanel,
  });
  const removeCommand = client.addSlashCommand({
    name: "pulse",
    context: "agent",
    description: pluginMessages.message("slashDescription"),
    argumentHint: "[panel]",
    async onSubmit({ args, rpc, agent, workspaceLayout }) {
      if (args.trim() !== "") {
        openPulse(workspaceLayout, agent.id);
        return;
      }
      await autoCoordinator.startAuto({
        hostId: agent.hostId,
        agentId: agent.id,
        rpc: (input) => rpc(autoRpc, input),
        readSnapshot: (input) => rpc(snapshotRpc, input),
        onManualActive: () => openPulse(workspaceLayout, agent.id),
        onInstallRequired: () => openPulse(workspaceLayout, agent.id),
      });
    },
  });
  const removePill = client.addComposerPillItem({
    id: "pulse",
    title: pluginMessages.message("title"),
    Component: PulsePill,
  });
  return async () => {
    autoCoordinator.reset();
    await removePill();
    await removeCommand();
    await removePanel();
  };
}
