/** Fit the parent even on short, split-screen and narrow phones. Keep the quiet zone inside the SVG when exported. */
import { color, radius } from "@sealed/tokens";
import { useState, type ComponentProps } from "react";
import { View } from "react-native";
import QRCode from "react-native-qrcode-svg";

export function QrCode({ text, label, size = 420, testID, getRef }: {
  text: string; label: string; size?: number; testID?: string; getRef?: ComponentProps<typeof QRCode>["getRef"];
}) {
  const [width, setWidth] = useState(0);
  // A Sealed link is at least 29 modules wide. Allocate the margin on all four edges.
  const quiet = Math.ceil(width * 4 / 29);
  return (
    <View
      style={{ width: "100%", maxWidth: size, aspectRatio: 1, backgroundColor: color.paper, borderRadius: radius.md, alignSelf: "center", justifyContent: "center", alignItems: "center" }}
      onLayout={(e) => setWidth(Math.floor(e.nativeEvent.layout.width))}
      accessible
      accessibilityRole="image"
      accessibilityLabel={label}
      testID={testID}
    >
      {width > 0 && <QRCode getRef={getRef} value={text} size={width} ecl="M" color={color.ink} backgroundColor={color.paper} quietZone={quiet} />}
    </View>
  );
}
