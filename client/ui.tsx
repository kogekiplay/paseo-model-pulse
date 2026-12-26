import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { createContext, useContext, useMemo, type ReactNode } from "react";
import { Pressable, Text, View, type TextStyle, type ViewStyle } from "react-native";
import { useEnglish } from "./locale";

type Theme = PluginHostProps["theme"];

function styles(theme: Theme, compact: boolean) {
  const { colors, fontSize } = theme;
  const size = fontSize?.base ?? 14;
  const padding = compact ? 12 : 18;
  const body: TextStyle = {
    color: colors.foreground, fontSize: size, lineHeight: Math.round(size * 1.5), flexShrink: 1,
  };
  const label: TextStyle = {
    ...body, fontSize: fontSize?.sm ?? 13, color: colors.foregroundMuted,
  };
  const title: TextStyle = { ...body, fontWeight: "600", fontSize: fontSize?.lg ?? 16 };
  const row: ViewStyle = { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 };
  const between: ViewStyle = { ...row, justifyContent: "space-between" };
  const card: ViewStyle = {
    gap: 12, padding, borderRadius: 14, backgroundColor: colors.surface1,
    borderColor: colors.border, borderWidth: 1,
  };
  const input: TextStyle = {
    color: colors.foreground, fontSize: size, paddingHorizontal: 12, paddingVertical: 10,
    minHeight: 46, minWidth: 0, backgroundColor: colors.surface0, borderWidth: 1,
    borderColor: colors.border, borderRadius: 9,
  };
  const divider: ViewStyle = { borderTopColor: colors.border, borderTopWidth: 1, paddingTop: 12 };
  return { colors, fontSize, size, compact, padding, body, label, title, row, between, card, input, divider };
}

const StyleContext = createContext<ReturnType<typeof styles> | null>(null);

export function PanelStyle({ theme, compact, children }: {
  theme: Theme;
  compact: boolean;
  children: ReactNode;
}) {
  const value = useMemo(() => styles(theme, compact), [theme, compact]);
  return <StyleContext.Provider value={value}>{children}</StyleContext.Provider>;
}

export function useUi() {
  const value = useContext(StyleContext);
  if (!value) throw new Error("Missing panel theme");
  return value;
}

export function Button({ label, accessibilityLabel, icon, onPress, disabled, primary, selected, role, expand }: {
  label: string;
  accessibilityLabel?: string;
  icon?: string;
  onPress: () => void;
  disabled?: boolean;
  primary?: boolean;
  selected?: boolean;
  role?: "radio" | "tab";
  expand?: boolean;
}) {
  const { body, size, colors } = useUi();
  const filled = (primary || selected) && !disabled;
  const color = filled ? colors.accentForeground : disabled ? colors.foregroundMuted : colors.foreground;
  const resolvedRole = role ?? "button";
  const resolvedLabel = accessibilityLabel ?? label;
  const isRadio = role === "radio";
  const isTab = role === "tab";
  const isDisabled = !!disabled;
  const checked = isRadio ? !!selected : undefined;
  const ariaSelected = isTab ? !!selected : (!isRadio && selected !== undefined ? selected : undefined);
  const accessibilityState = isRadio
    ? { disabled: isDisabled, checked }
    : ariaSelected !== undefined
      ? { disabled: isDisabled, selected: ariaSelected }
      : { disabled: isDisabled };
  return (
    <Pressable
      role={resolvedRole}
      accessibilityLabel={resolvedLabel}
      accessibilityRole={resolvedRole}
      accessibilityState={accessibilityState}
      aria-label={resolvedLabel}
      aria-disabled={isDisabled}
      aria-checked={checked}
      aria-selected={ariaSelected}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row", alignItems: "center", justifyContent: "center",
        flexGrow: expand ? 1 : 0, flexShrink: 1, gap: 6, minHeight: 44, minWidth: 44,
        paddingVertical: 8, paddingHorizontal: 10, borderRadius: 9, borderWidth: 1,
        backgroundColor: filled ? colors.accent : colors.surface2,
        borderColor: filled || selected ? colors.accent : colors.border,
        opacity: pressed ? 0.75 : 1,
      })}
    >
      {icon && <Icon name={icon} color={color} size={size + 2} />}
      <Text style={[body, { color, fontWeight: filled ? "600" : "500", textAlign: "center" }]}>
        {label}
      </Text>
    </Pressable>
  );
}

export function Notice({ children, error, success }: { children: ReactNode; error?: boolean; success?: boolean }) {
  const { body, colors } = useUi();
  const borderLeftColor = error
    ? colors.statusDanger
    : success
      ? colors.statusSuccess
      : colors.statusWarning;
  return (
    <View style={{ borderLeftColor, borderLeftWidth: 3, paddingLeft: 10 }}>
      <Text style={body} accessibilityRole={error ? "alert" : undefined} accessibilityLiveRegion="polite" selectable>
        {children}
      </Text>
    </View>
  );
}

export function Field({ label, value }: { label: string; value: string | null }) {
  const ui = useUi();
  const english = useEnglish();
  return (
    <View style={{ flexGrow: 1, flexBasis: ui.compact ? 122 : 140, minWidth: 0 }}>
      <Text style={ui.label}>{label}</Text>
      <Text selectable style={ui.body}>{value || (english ? "Unknown" : "未知")}</Text>
    </View>
  );
}
