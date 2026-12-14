/** Lab: benchmarks, the monitor record, and codec experiments. Send and Receive do not read these settings. */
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
      <Title eyebrow="Lab">Benchmarks and experiments</Title>
      <P>Send and Receive stay on QR, the default error correction, and the built-in colour reader. The choices here are for measuring and trying codecs. They do not change those screens.</P>
      <Button title="Benchmark" tone="primary" testID="lab-bench" onPress={() => router.push("/bench")} />
      <P tone="subtle">The benchmark runs the full test matrix on this phone, a two-device film and show, and the monitor record for a filmed run.</P>

      <Stack>
        <H2>Screen modem</H2>
        <P>Remembered for benchmark streams. Everyday sends stay on QR.</P>
        <OpticalModemField />
      </Stack>

      <Stack>
        <H2>Colour demodulation</H2>
        <P>How a benchmark film reads each grid cell. Sealed is the built-in decoder. LDA learns colours from frames it has already decoded. It does not change Send or Receive.</P>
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
        <P>Inner error-correction parity for benchmark grid and palette streams. FEC-1 · parity 48 is what Send and Receive use. AprilTag v3 cannot combine with palette or FEC other than FEC-1.</P>
        <FecField value={fecLevel} onChange={setFecLevel} />
      </Stack>
    </Screen>
  );
}
