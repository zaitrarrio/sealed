/** Lab: every measurement and codec experiment. Send and Receive do not read these settings. */
import { router } from "expo-router";
import { FecField, useFecLevel } from "../src/components/fec-field";
import { OpticalModemField } from "../src/components/optical-modem-field";
import { session, useSession } from "../src/lib/session";
import { Button, H2, P, Screen, Segmented, Stack, Title } from "../src/ui/kit";

export default function Lab() {
  const s = useSession();
  const [fecLevel, setFecLevel] = useFecLevel();
  return (
    <Screen>
      <Title eyebrow="Lab">Measurements</Title>
      <P>Send and Receive stay on the everyday path. Everything that measures a codec, ranks a protocol, or films a test lives on this screen.</P>

      <Stack>
        <H2>On this device</H2>
        <P>This phone builds each test and decodes it. No second phone, and no camera.</P>
        <Button title="On this device" testID="lab-bench" onPress={() => router.push({ pathname: "/bench", params: { mode: "device" } })} />
      </Stack>

      <Stack>
        <H2>Two phones</H2>
        <P>One phone plays the codes. The other points its camera at that screen and writes the score. Open Play on the phone that will show the codes, and Score on the phone that will film them.</P>
        <Button title="Play the test" testID="lab-bench-play" onPress={() => router.push({ pathname: "/bench", params: { mode: "play" } })} />
        <Button title="Score the test" testID="lab-bench-score" onPress={() => router.push({ pathname: "/bench", params: { mode: "score" } })} />
      </Stack>

      <Stack>
        <H2>Rank send protocols</H2>
        <P>Plays every send configuration for 20 seconds. Record that screen with the phone that will receive, then mark which codes the recording could read. Open sends then use the fastest one that worked.</P>
        <Button title="Rank protocols" testID="open-calibrate" onPress={() => router.push("/calibrate")} />
      </Stack>

      <Stack>
        <H2>Screen modem</H2>
        <P>Remembered for these tests. Everyday sends stay on QR.</P>
        <OpticalModemField />
      </Stack>

      <Stack>
        <H2>Colour demodulation</H2>
        <P>How Score the test reads each grid cell. Sealed is the built-in decoder. LDA learns colours from frames it has already decoded. It does not change Send or Receive.</P>
        <Segmented
          label="Colour demodulation"
          value={s.settings.demod ?? "sealed"}
          onChange={(v) => void session.updateSettings({ demod: v })}
          options={[
            ["sealed", "Sealed"],
            ["lda", "LDA"],
          ]}
        />
      </Stack>

      <Stack>
        <H2>FEC level</H2>
        <P>Inner error-correction parity for test grid and palette streams. FEC-1 · parity 48 is what Send and Receive use. AprilTag v3 cannot combine with palette or FEC other than FEC-1.</P>
        <FecField value={fecLevel} onChange={setFecLevel} />
      </Stack>
    </Screen>
  );
}
