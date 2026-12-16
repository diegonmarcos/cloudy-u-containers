// Tester: the my-ai-api (cloud-agi-goose) container does NOT install or expect
// an Android build toolchain (owner rule 8: Android/Gradle builds run in CI
// only). On 2026-12-16 a 5.8 GB hand-installed toolchain/ (android-sdk,
// gradle-home, jdk, kotlinc, qemu-x86 wrappers) was removed from the
// my-ai-api-home volume; nothing declared in this service may bring it back.
//
// It must fail when the image build, start script, compose, flake or
// build.json mention an Android SDK / Gradle / Kotlin compiler / qemu-user
// x86 wrapper install, ANDROID_HOME / ANDROID_SDK_ROOT, or a ~/toolchain path.
//
// Usage: node test-my-ai-no-android-toolchain.mjs [serviceRoot]
//   (cwd = src/code; serviceRoot defaults to the service dir; exit 0 = PASS)
import { readFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(process.argv[2] || join(import.meta.dirname, "..", ".."));
const files = ["src/code/Dockerfile", "src/code/start.sh", "src/compose.nix",
  "src/flake.nix", "src/build.json", "build.json"];
const banned = [
  [/android[-_ ]?sdk|cmdline-tools|sdkmanager|build-tools;/i, "Android SDK"],
  [/ANDROID_(HOME|SDK_ROOT)/, "ANDROID_HOME/ANDROID_SDK_ROOT"],
  [/gradle(-home|w\b|\.zip|-[0-9]+\.[0-9]+)|GRADLE_(USER_)?HOME/i, "Gradle"],
  [/kotlinc|kotlin-compiler|kotlin\.zip/i, "Kotlin compiler"],
  [/qemu-(user|x86|deb)|qemu-x86_64-static|binfmt/i, "qemu x86 wrapper"],
  [/openjdk|temurin|default-jdk|jdk-?[0-9]+/i, "JDK"],
  [/(appuser|HOME|~)\/toolchain\b/, "~/toolchain path"],
];
let fail = 0, pass = 0;
const check = (name, ok, detail = "") => {
  if (ok) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.error(`FAIL ${name}${detail ? ` - ${detail}` : ""}`); }
};
for (const f of files) {
  const p = join(root, f);
  if (!existsSync(p)) { check(`${f} exists`, false, p); continue; }
  // comments may explain the removal; only live lines count
  const live = readFileSync(p, "utf8").split("\n")
    .filter((l) => !/^\s*(#|\/\/)/.test(l));
  for (const [re, label] of banned) {
    const hit = live.find((l) => re.test(l));
    check(`${f}: no ${label}`, !hit, hit && hit.trim().slice(0, 120));
  }
}
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
