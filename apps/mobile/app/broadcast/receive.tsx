/** Old route. Open screen streams are read by Receive, which detects the format. */
import { Redirect } from "expo-router";

export default function BroadcastReceive() {
  return <Redirect href={{ pathname: "/inbox", params: { listen: "1" } }} />;
}
