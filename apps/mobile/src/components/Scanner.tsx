/**
 * Camera QR scanner (VisionCamera object output, the platform's native barcode detector) with a paste fallback.
 * `onCode` receives each decoded text; returning null accepts it (scanning stops), a string keeps scanning and
 * shows the message.
 *
 * A well-formed Sealed code made by a web client this app does not trust yet (a development server on the LAN,
 * a self-hosted deployment) is not rejected outright: the scanner names the origin and asks the user to trust
 * it. Trusted origins are kept in Settings, where they can be removed.
 */
import { color, radius } from "@sealed/tokens";
import * as Clipboard from "expo-clipboard";
import { useIsFocused } from "expo-router";
import { useCallback, useMemo, useRef, useState } from "react";
import { StyleSheet, View } from "react-native";
import { Camera, useCameraDevice, useCameraPermission, useObjectOutput, type ScannedObject, type ScannedObjectType } from "react-native-vision-camera";
import { useAppActive } from "../lib/app-state";
import { UnknownOriginError, parseCode } from "@sealed/core";
import { acceptedOrigins } from "../lib/config";
import { session } from "../lib/session";
import { B, Button, Card, Field, Notice, P, Row, Spinner, errorMessage } from "../ui/kit";

const QR_TYPES: ScannedObjectType[] = ["qr"];

export interface ScannerProps {
  onCode: (text: string) => string | null | Promise<string | null>;
  label?: string;
  pasteLabel?: string;
  autoStart?: boolean;
}

export function Scanner({ onCode, autoStart = true, label = "Point the camera at the code — anywhere in view is fine", pasteLabel = "Or paste a code or link" }: ScannerProps) {
  const [enabled, setEnabled] = useState(autoStart);
  const device = useCameraDevice("back");
  const { hasPermission, requestPermission } = useCameraPermission();
  const focused = useIsFocused();
  const appActive = useAppActive();
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [paste, setPaste] = useState("");
  const [accepted, setAccepted] = useState(false);
  const [trustAsk, setTrustAsk] = useState<{ text: string; origin: string } | null>(null);
  const handling = useRef(false);
  const lastText = useRef("");
  const onCodeRef = useRef(onCode);
  onCodeRef.current = onCode;

  const handle = useCallback(async (text: string, fromCamera: boolean) => {
    if (handling.current) return;
    if (fromCamera && text === lastText.current) return;
    lastText.current = text;
    handling.current = true;
    setBusy(true);
    try {
      try {
        parseCode(text, acceptedOrigins());
      } catch (e) {
        if (e instanceof UnknownOriginError) {
          setMessage(null);
          setTrustAsk({ text, origin: e.origin });
          return;
        }
        // Anything else is the screen's to explain.
      }
      const err = await onCodeRef.current(text);
      setMessage(err);
      if (err === null) {
        setAccepted(true);
        setPaste("");
      }
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e));
    } finally {
      handling.current = false;
      setBusy(false);
    }
  }, []);

  const output = useObjectOutput({
    types: QR_TYPES,
    onObjectsScanned: (objects: ScannedObject[]) => {
      for (const o of objects) {
        const value = (o as { value?: string }).value;
        if (value) {
          void handle(value, true);
          break;
        }
      }
    },
  });

  const outputs = useMemo(() => [output], [output]);
  const cameraOn = enabled && hasPermission && device !== undefined && focused && appActive && !accepted && trustAsk === null;

  const trustAndContinue = (ask: { text: string; origin: string }) => {
    setTrustAsk(null);
    void session
      .trustOrigin(ask.origin)
      .then(() => {
        lastText.current = "";
        return handle(ask.text, false);
      })
      .catch((e: unknown) => setMessage(errorMessage(e)));
  };

  return (
    <View style={{ gap: 12 }}>
      {!enabled ? (
        <Button title="Start camera" onPress={() => setEnabled(true)} />
      ) : !hasPermission ? (
        <Notice>
          <View style={{ gap: 8 }}>
            <P>Sealed needs the camera to scan codes. Nothing is recorded or uploaded.</P>
            <Row>
              <Button title="Allow camera" tone="primary" onPress={() => {
                void requestPermission().then(granted => {
                  setMessage(granted ? null : "Camera permission denied. Allow access in device settings or enter the code below.");
                }, () => setMessage("Camera permission unavailable. Enter the code below."));
              }} />
            </Row>
          </View>
        </Notice>
      ) : device === undefined ? (
        <Notice tone="danger">No camera is available on this device. Paste the code instead.</Notice>
      ) : (
        <View style={styles.frame} accessibilityLabel={label}>
          <Camera style={StyleSheet.absoluteFill} device={device} isActive={cameraOn} outputs={outputs} onError={(e) => setMessage(e.message)} />
        </View>
      )}
      {trustAsk ? (
        <Card>
          <P tone="default">
            This code was made by <B>{trustAsk.origin}</B>, which this app has not been set up to trust.
          </P>
          <P tone="subtle">
            Trust it only if you know this is your own Sealed web client (for example a development server or your organization's deployment). You can remove it later in Settings.
          </P>
          <Row>
            <Button title="Trust and continue" tone="primary" onPress={() => trustAndContinue(trustAsk)} testID="trust-origin" />
            <Button
              title="Cancel"
              tone="ghost"
              onPress={() => {
                setTrustAsk(null);
                lastText.current = "";
              }}
            />
          </Row>
        </Card>
      ) : null}
      <P tone="subtle">{label}</P>
      {busy ? <Spinner label="Checking the code…" /> : null}
      {message ? <Notice tone="danger">{message}</Notice> : null}
      <Field testID="paste-code" label={pasteLabel} value={paste} onChangeText={setPaste} autoCapitalize="none" autoCorrect={false} placeholder="https://…" />
      <Row>
        <Button title="Use pasted code" testID="use-code" disabled={!paste.trim() || busy} onPress={() => void handle(paste.trim(), false)} />
        <Button
          title="Paste from clipboard"
          tone="ghost"
          onPress={() => {
            void Clipboard.getStringAsync().then((t) => {
              if (t) {
                setPaste(t);
                void handle(t.trim(), false);
              } else setMessage("The clipboard is empty.");
            }, () => setMessage("Clipboard unavailable. Enter the code manually."));
          }}
        />
      </Row>
    </View>
  );
}

export const scannerStyles = StyleSheet.create({
  // Full frame, no alignment box: the platform detector finds a code anywhere in view.
  frame: { aspectRatio: 3 / 4, width: "100%", borderRadius: radius.lg, overflow: "hidden", backgroundColor: color.bgSunken },
});
const styles = scannerStyles;
