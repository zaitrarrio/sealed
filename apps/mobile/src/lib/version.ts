/** What build this is: app version, native build number, and the commit it was built from. */
import Constants from "expo-constants";
import { formatVersionLine } from "./version-format";

/**
 * The commit is baked into app.config.ts `extra.gitSha` from
 * EAS_BUILD_GIT_COMMIT_HASH at build time; it is absent in local dev.
 */
export function versionLine(): string {
  const extra = Constants.expoConfig?.extra as { gitSha?: unknown } | undefined;
  const gitSha = typeof extra?.gitSha === "string" ? extra.gitSha : null;
  return formatVersionLine(Constants.expoConfig?.version, Constants.nativeBuildVersion, gitSha);
}
