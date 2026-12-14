/** Chooses how the next Send moves the files. */
import { color, radius, size, space } from "@sealed/tokens";
import { router } from "expo-router";
import { Pressable, Text, View } from "react-native";
import { SEND_MODES, sendModeOptionDetail, sendModeOptionLabel, sendModePath, type SendModeChoice } from "../lib/mode-resolution";
import { session } from "../lib/session";
import { fonts } from "../ui/kit";

export function SendModePicker({ current }: { current: SendModeChoice }) {
  return (
    <View accessibilityRole="radiogroup" accessibilityLabel="How to send" style={{ gap: space.sm }}>
      <Text style={{ color: color.textMuted, fontFamily: fonts.body, fontSize: size.sm }}>How to send</Text>
      {SEND_MODES.map((id) => {
        const on = id === current;
        return (
          <Pressable
            key={id}
            accessibilityRole="radio"
            accessibilityState={{ checked: on }}
            testID={`send-mode-${id}`}
            onPress={() => {
              void session.updateSettings({ sendMode: id });
              if (id !== current) router.replace(sendModePath(id));
            }}
            style={{
              minHeight: 44,
              justifyContent: "center",
              gap: 2,
              paddingHorizontal: space.md,
              paddingVertical: space.sm,
              borderRadius: radius.md,
              borderWidth: 1,
              borderColor: on ? color.amber : color.line,
              backgroundColor: on ? color.amberSoft : "transparent",
            }}
          >
            <Text style={{ color: on ? color.amber : color.text, fontFamily: fonts.bodyBold, fontSize: size.sm }}>{sendModeOptionLabel(id)}</Text>
            <Text style={{ color: color.textSubtle, fontFamily: fonts.body, fontSize: size.xs }}>{sendModeOptionDetail(id)}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}
