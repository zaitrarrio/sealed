/** A phone camera scanned a hybrid device offer: continue collecting frames on Secure offline send. */
import { Redirect, useLocalSearchParams } from "expo-router";

export default function HybridOfferLanding() {
  const { ref } = useLocalSearchParams<{ ref?: string }>();
  return <Redirect href={ref ? { pathname: "/offline/send", params: { ref } } : "/offline/send"} />;
}
