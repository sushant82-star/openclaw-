// Android Fastlane release gate tests keep Play uploads tied to mobile release refs.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const fastfilePath = path.join(process.cwd(), "apps", "android", "fastlane", "Fastfile");
const wearBuildGradlePath = path.join(process.cwd(), "apps", "android", "wear", "build.gradle.kts");
const playIconPath = path.join(
  process.cwd(),
  "apps",
  "android",
  "fastlane",
  "metadata",
  "android",
  "en-US",
  "images",
  "icon.png",
);
const wearManifestPath = path.join(
  process.cwd(),
  "apps",
  "android",
  "wear",
  "src",
  "main",
  "AndroidManifest.xml",
);
const wearAdaptiveIconPath = path.join(
  process.cwd(),
  "apps",
  "android",
  "wear",
  "src",
  "main",
  "res",
  "mipmap-anydpi",
  "ic_launcher.xml",
);
const wearRoundAdaptiveIconPath = path.join(
  process.cwd(),
  "apps",
  "android",
  "wear",
  "src",
  "main",
  "res",
  "mipmap-anydpi",
  "ic_launcher_round.xml",
);
const wearLauncherForegroundPath = path.join(
  process.cwd(),
  "apps",
  "android",
  "wear",
  "src",
  "main",
  "res",
  "drawable",
  "ic_openclaw_launcher_foreground.xml",
);

function readFastfile(): string {
  return readFileSync(fastfilePath, "utf8");
}

function functionBody(source: string, name: string): string {
  const startMarker = `def ${name}`;
  const start = source.indexOf(startMarker);
  if (start < 0) {
    throw new Error(`missing Fastlane helper ${name}`);
  }

  const rest = source.slice(start + startMarker.length);
  const nextDef = rest.search(/\n(?:def|load_env_file|platform) /);
  return nextDef < 0 ? rest : rest.slice(0, nextDef);
}

function laneBody(source: string, name: string): string {
  const startMarker = `lane :${name} do`;
  const start = source.indexOf(startMarker);
  if (start < 0) {
    throw new Error(`missing Fastlane lane ${name}`);
  }

  const rest = source.slice(start + startMarker.length);
  const nextLane = rest.search(/\n\s*(?:desc |lane :|end\nend)/);
  return nextLane < 0 ? rest : rest.slice(0, nextLane);
}

describe("Android Fastlane release upload gates", () => {
  it("enforces the paired version range without narrowing phone-only workflows", () => {
    const fastfile = readFastfile();
    const syncChangelog = functionBody(fastfile, "sync_android_changelog!");
    const metadataUpload = functionBody(fastfile, "upload_play_store_metadata!");
    const buildUpload = functionBody(fastfile, "upload_play_store_build!");
    const wearBuildGradle = readFileSync(wearBuildGradlePath, "utf8");

    expect(fastfile).toContain("def sync_android_changelog!(version_code, include_wear: false)");
    expect(syncChangelog).toContain("if include_wear");
    expect(syncChangelog).toContain("wear_version_code(version_code)");
    expect(metadataUpload).toContain(
      "sync_android_changelog!(version_metadata.fetch(:version_code))",
    );
    expect(metadataUpload).not.toContain("include_wear: true");
    expect(buildUpload).toContain(
      "sync_android_changelog!(version_metadata.fetch(:version_code), include_wear: true)",
    );
    expect(fastfile).toContain("unless (1..49).cover?(build_number)");
    expect(fastfile).toContain("50 through 99 remain phone-only");
    expect(fastfile).toContain("if version_code > 2_100_000_000");

    expect(wearBuildGradle).toContain('tasks.register("validatePairedWearVersionCode")');
    expect(wearBuildGradle).toContain("doLast {");
    expect(wearBuildGradle).toContain("check(buildNumber in 1..49)");
    expect(wearBuildGradle).toContain("androidComponents {");
    expect(wearBuildGradle).toContain(
      "variant.lifecycleTasks.registerPreBuild(validatePairedWearVersionCode)",
    );
    expect(wearBuildGradle).not.toContain("check(openClawAndroidBuildNumber");
    expect(wearBuildGradle).not.toContain("gradle.startParameter.taskNames");
    expect(wearBuildGradle).not.toContain("gradle.taskGraph");
  });

  it("preflights and records mobile release refs around Play build upload", () => {
    const fastfile = readFastfile();
    const uploadBuild = functionBody(fastfile, "upload_play_store_build!");
    const atomicUpload = functionBody(fastfile, "upload_play_builds_atomically!");
    const booleanEnv = functionBody(fastfile, "fastlane_boolean_env");

    expect(fastfile).toContain("def mobile_release_ref_command");
    expect(fastfile).toContain("def release_git_sha");
    expect(fastfile).toContain('"--root"');
    expect(fastfile).toContain('"--sha"');
    expect(fastfile).toContain("repo_root");
    expect(uploadBuild).toContain("release_sha = release_git_sha");
    expect(uploadBuild).toContain("upload_screenshots: false");
    expect(uploadBuild).toContain(
      "validate_android_screenshots!(upload_screenshots: upload_screenshots, expected_git_sha: release_sha)",
    );
    expect(uploadBuild).not.toContain("play_screenshot_upload_requested?");
    expect(uploadBuild).not.toContain('ENV["SUPPLY_UPLOAD_SCREENSHOTS"]');
    expect(uploadBuild).toContain("ensure_mobile_release_ref_available!");
    expect(uploadBuild).toContain("validate_android_release_artifact_manifest!");
    expect(uploadBuild).toContain("record_mobile_release_ref!");
    expect(uploadBuild.match(/^\s+sha: release_sha$/gmu)).toHaveLength(2);
    expect(uploadBuild.indexOf("ensure_mobile_release_ref_available!")).toBeLessThan(
      uploadBuild.indexOf("upload_play_builds_atomically!("),
    );
    expect(uploadBuild.indexOf("validate_android_screenshots!")).toBeLessThan(
      uploadBuild.indexOf("upload_play_builds_atomically!("),
    );
    expect(uploadBuild.indexOf("validate_android_release_artifact_manifest!")).toBeLessThan(
      uploadBuild.indexOf("ensure_mobile_release_ref_available!"),
    );
    expect(uploadBuild.indexOf("record_mobile_release_ref!")).toBeGreaterThan(
      uploadBuild.indexOf("upload_play_builds_atomically!("),
    );
    expect(uploadBuild).toContain("unless play_validate_only?");
    expect(atomicUpload.match(/client\.upload_bundle\(/g)).toHaveLength(2);
    expect(atomicUpload.match(/client\.begin_edit\(/g)).toHaveLength(1);
    expect(atomicUpload.match(/client\.commit_current_edit!/g)).toHaveLength(1);
    expect(atomicUpload).toContain("client.validate_current_edit!");
    expect(atomicUpload).toContain("client.abort_current_edit");
    expect(booleanEnv).toContain('["1", "yes", "true", "on"]');
    expect(booleanEnv).toContain('["0", "no", "false", "off"]');
    expect(atomicUpload).toContain(
      'fastlane_boolean_env("ACK_BUNDLE_INSTALLATION_WARNING", default: false)',
    );
    expect(atomicUpload).toContain(
      'fastlane_boolean_env("SUPPLY_RESCUE_CHANGES_NOT_SENT_FOR_REVIEW", default: true)',
    );
  });

  it("generates fresh screenshots before building and uploading a release", () => {
    const fastfile = readFastfile();
    const releaseUpload = laneBody(fastfile, "release_upload");
    const screenshotCapture = functionBody(fastfile, "capture_android_screenshots!");
    const playStore = laneBody(fastfile, "play_store");

    expect(releaseUpload).toContain("screenshots");
    expect(releaseUpload.indexOf("screenshots")).toBeLessThan(
      releaseUpload.indexOf("build_release_artifacts!"),
    );
    expect(releaseUpload.indexOf("screenshots")).toBeLessThan(
      releaseUpload.indexOf("upload_play_store_build!"),
    );
    expect(releaseUpload).toContain('ENV["SUPPLY_UPLOAD_SCREENSHOTS"] = "1"');
    expect(releaseUpload).toContain("upload_images: true");
    expect(releaseUpload).toContain("upload_screenshots: true");
    expect(screenshotCapture.match(/--form-factor/g)).toHaveLength(1);
    expect(screenshotCapture).toContain('"all"');
    expect(playStore).toContain("upload_play_store_build!(version_metadata)");
    expect(playStore).not.toContain("upload_screenshots: true");
  });

  it("requires current phone and Wear evidence only when screenshot upload is explicit", () => {
    const fastfile = readFastfile();
    const validateScreenshots = functionBody(fastfile, "validate_android_screenshots!");
    const validateSet = functionBody(fastfile, "validate_current_screenshot_set!");
    const metadataUpload = functionBody(fastfile, "upload_play_store_metadata!");

    expect(validateScreenshots).toContain("return unless upload_screenshots");
    expect(validateScreenshots.match(/validate_current_screenshot_set!/g)).toHaveLength(2);
    expect(validateScreenshots).toContain('form_factor: "phone"');
    expect(validateScreenshots).toContain('form_factor: "wear"');
    expect(validateSet).toContain('"node"');
    expect(validateSet).toContain('"--import"');
    expect(validateSet).toContain('"tsx"');
    expect(validateSet).toContain("android_screenshot_manifest_script");
    expect(validateSet).toContain('"--form-factor"');
    expect(validateSet).toContain('"--expected-git-sha"');
    expect(metadataUpload).toContain("if upload_screenshots");
    expect(metadataUpload).toContain(
      "validate_android_screenshots!(upload_screenshots: true, expected_git_sha: release_git_sha)",
    );
  });

  it("ships the canonical OpenClaw icon in Wear and Play formats", () => {
    const playIcon = readFileSync(playIconPath);
    expect(playIcon.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    expect(playIcon.readUInt32BE(16)).toBe(512);
    expect(playIcon.readUInt32BE(20)).toBe(512);
    expect(playIcon[24]).toBe(8);
    expect(playIcon[25]).toBe(6);
    expect(playIcon.byteLength).toBeLessThanOrEqual(1024 * 1024);

    const wearManifest = readFileSync(wearManifestPath, "utf8");
    expect(wearManifest).toContain('android:icon="@mipmap/ic_launcher"');
    expect(wearManifest).toContain('android:roundIcon="@mipmap/ic_launcher_round"');

    for (const adaptiveIconPath of [wearAdaptiveIconPath, wearRoundAdaptiveIconPath]) {
      const wearAdaptiveIcon = readFileSync(adaptiveIconPath, "utf8");
      expect(wearAdaptiveIcon).toContain(
        '<foreground android:drawable="@drawable/ic_openclaw_launcher_foreground" />',
      );
      expect(wearAdaptiveIcon).toContain(
        '<monochrome android:drawable="@drawable/ic_openclaw_launcher_foreground" />',
      );
    }

    const wearLauncherForeground = readFileSync(wearLauncherForegroundPath, "utf8");
    expect(wearLauncherForeground).toContain('android:scaleX="0.5"');
    expect(wearLauncherForeground).toContain('android:scaleY="0.5"');
    expect(wearLauncherForeground).toContain(
      "M60,10C30,10 15,35 15,55C15,75 30,95 45,100L45,110L55,110L55,100",
    );
    expect(wearLauncherForeground).toContain("#FFFF4D4D");
    expect(wearLauncherForeground).toContain("#FF991B1B");
    expect(wearLauncherForeground).toContain("#050810");
    expect(wearLauncherForeground).toContain("#00E5CC");
    expect(wearLauncherForeground).not.toContain("M45,67C50,71");
  });
});
