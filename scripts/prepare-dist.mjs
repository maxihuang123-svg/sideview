import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fs.realpathSync(fileURLToPath(new URL("../", import.meta.url)));
const dist = path.join(root, "dist");
fs.mkdirSync(dist, { recursive: true });
if (fs.realpathSync(dist) !== dist) throw new Error("Refusing to build into a linked dist directory.");

// A removed module from an earlier build must never reach the next tarball.
for (const name of ["client", "server", "shared"]) {
  const target = path.join(dist, name);
  if (!fs.existsSync(target)) continue;
  if (fs.realpathSync(target) !== target || !fs.lstatSync(target).isDirectory()) {
    throw new Error("Expected an ordinary build output directory at " + target);
  }
  fs.rmSync(target, { recursive: true });
}

// Vite bundles these dependencies. Keep their distribution notices with the built client.
const notices = ["Sideview browser dependencies"];
for (const name of ["react", "react-dom", "scheduler", "lucide-react", "motion", "framer-motion",
  "motion-dom", "motion-utils", "tslib"]) {
  const folder = path.join(root, "node_modules", name);
  const pkg = JSON.parse(fs.readFileSync(path.join(folder, "package.json"), "utf8"));
  const files = fs.readdirSync(folder).filter((file) => /^(?:license|copyrightnotice)(?:\.(?:md|txt))?$/i.test(file));
  if (!files.length) throw new Error("Missing distribution notice for " + name);
  notices.push(name + " " + pkg.version, ...files.map((file) =>
    fs.readFileSync(path.join(folder, file), "utf8").replace(/\r\n/g, "\n").trim()));
}
const output = path.join(dist, "THIRD_PARTY_NOTICES.txt");
fs.rmSync(output, { force: true });
fs.writeFileSync(output, notices.join("\n\n") + "\n", { flag: "wx" });
