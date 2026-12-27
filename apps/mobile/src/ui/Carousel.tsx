import { color } from "@sealed/tokens";
import { useState, type ReactNode } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";

export function Carousel({ label, slides }: { label: string; slides: { id: string; label: string; content: ReactNode }[] }) {
  const [selected, select] = useState(slides[0]?.id);
  const [start, setStart] = useState(0);
  const index = Math.max(0, slides.findIndex(s => s.id === selected));
  const current = slides[index];
  const step = (n: number) => select(slides[(index + n + slides.length) % slides.length]?.id);
  if (!current) return null;
  function arrow(n: number) {
    return <Pressable accessibilityRole="button" accessibilityLabel={n > 0 ? "Next slide" : "Previous slide"}
      onPress={() => step(n)} style={{ minWidth: 44, minHeight: 44, alignItems: "center", justifyContent: "center" }}>
      <Text style={{ color: color.text, fontSize: 24 }}>{n > 0 ? "›" : "‹"}</Text>
    </Pressable>;
  }
  return <View accessibilityLabel={label} style={{ backgroundColor: "#12272e", borderColor: color.lineStrong, borderWidth: 1, borderRadius: 20 }}>
    <View accessibilityLiveRegion="polite" onTouchStart={event => setStart(event.nativeEvent.pageX)}
      onMoveShouldSetResponder={event => Math.abs(event.nativeEvent.pageX - start) > 32}
      onResponderRelease={event => {
        const dx = event.nativeEvent.pageX - start;
        if (Math.abs(dx) >= 42) step(dx < 0 ? 1 : -1);
      }}>{current.content}</View>
    {slides.length > 1 && <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: 8 }}>
      {arrow(-1)}
      <ScrollView horizontal style={{ flex: 1 }}>
        {slides.map((slide, n) => <Pressable key={slide.id} accessibilityLabel={`Show ${slide.label}`} accessibilityRole="button"
          accessibilityState={{ selected: n === index }} onPress={() => select(slide.id)} style={{ padding: 14, minWidth: 44, minHeight: 44, justifyContent: "center" }}>
          <View style={{ width: n === index ? 16 : 7, height: 7, borderRadius: 10, backgroundColor: n === index ? color.amber : color.textSubtle }} />
        </Pressable>)}
      </ScrollView>
      <Text style={{ color: color.textMuted }}>{index + 1} / {slides.length}</Text>
      {arrow(1)}
    </View>}
  </View>;
}
