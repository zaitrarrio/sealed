/** Chooses how the next Send moves the files, and keeps the benchmark one tap away. */
import { color, radius, size, space } from "@sealed/tokens";
import { router } from "expo-router";
import { Pressable, Text, View } from "react-native";
import { SEND_MODES, sendModeOptionLabel, sendModePath, type SendModeChoice } from "../lib/mode-resolution";
import { session } from "../lib/session";
import { Button, P, Stack, fonts } from "../ui/kit";

export function SendModePicker({ current }: { current: SendModeChoice }) {
  return (
    <Stack>
      <P tone="subtle">How to send</P>
      <View accessibilityRole="radiogroup" accessibilityLabel="How to send" style={{ gap: space.sm }}>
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
                paddingHorizontal: space.md,
                paddingVertical: space.sm,
                borderRadius: radius.md,
                borderWidth: 1,
                borderColor: on ? color.amber : color.line,
                backgroundColor: on ? color.amberSoft : "transparent",
              }}
            >
              <Text style={{ color: on ? color.amber : color.text, fontFamily: on ? fonts.bodyBold : fonts.body, fontSize: size.sm }}>{sendModeOptionLabel(id)}</Text>
            </Pressable>
          );
        })}
      </View>
      <Button title="Benchmark" tone="ghost" testID="send-open-bench" onPress={() => router.push("/bench")} />
    </Stack>
  );
}
