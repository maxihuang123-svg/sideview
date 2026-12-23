/** Folders that support a project without being part of the app itself: tests, docs, samples and tooling. */
const NOISE_FOLDERS = new Set([
  "tests", "test", "__tests__", "fixtures", "__fixtures__", "__mocks__", "docs", "doc", "examples", "storybook",
  ".storybook", "e2e", "cypress", "playwright", "scripts", "uireview", "ui-review", "stripe-test-harness",
  "test-harness", "drill", "mock-server",
]);

/** Too ambiguous further down ("app/archive/page.tsx" is a real screen), but clear at the top of a repository. */
const TOP_LEVEL_NOISE = /^(?:design|designs|ci|archive|vendor|third_party|prototypes?|poc|.+-poc)$/i;

/** Xcode and Gradle name test folders after what they test: `AppTests`, `AppUITests`, `androidTest`. */
const NATIVE_TEST_FOLDER = /[a-z0-9](?:UI)?Tests?$/;

const NOISE_FILE =
  /\.(?:test|spec|stories|story)\.[^./]+$|(?:Tests?|Spec)\.(?:swift|kt)$|(?:^|\/)(?:test_[^/]*|conftest)\.py$|_test\.(?:py|go)$|\.(?:config|setup)\.[cm]?[jt]s$|(?:^|\/)\.[^/]+$/;

export function isNoiseFolder(name: string, topLevel = false): boolean {
  return (
    NOISE_FOLDERS.has(name.toLowerCase()) ||
    NATIVE_TEST_FOLDER.test(name) ||
    // Hidden folders hold editor, agent and CI settings, sometimes even whole copies of the project
    name.startsWith(".") ||
    (topLevel && TOP_LEVEL_NOISE.test(name))
  );
}

/** Only the path inside the project counts, so a project that lives in a folder called "test" works as usual. */
export function isNoisePath(relativePath: string): boolean {
  const folders = relativePath.replace(/\\/g, "/").split("/").slice(0, -1);
  return folders.some((name, depth) => isNoiseFolder(name, depth === 0)) || NOISE_FILE.test(relativePath);
}
