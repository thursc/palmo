import { execFileSync } from "node:child_process";

if (!process.env.npm_execpath) {
  throw new Error("Run via npm run check:pack after npm run build.");
}

// Run the same npm CLI on every platform, including Windows without a shell.
const output = execFileSync(process.execPath, [
  process.env.npm_execpath, "pack", "--dry-run", "--ignore-scripts", "--json",
], { encoding: "utf8" });
const [pkg] = JSON.parse(output);
const paths = pkg.files.map(file => file.path);
const required = [
  "dist/cli/index.js", "dist/mcp/server.js", "android-helper/build-dex.sh", "README.md", "LICENSE",
];
const missing = required.filter(path => !paths.includes(path));
if (!paths.some(path => /^android-helper\/src\/.+\.java$/.test(path))) {
  missing.push("android-helper/src/**/*.java");
}
if (missing.length) throw new Error("Missing npm package files: " + missing.join(", "));
const forbidden = paths.filter(path => /\.(dex|sha256|tmp|class)$|video-decoder/i.test(path));
if (forbidden.length) {
  throw new Error("Forbidden npm package files: " + forbidden.join(", "));
}
console.log("Checked " + pkg.files.length + " package files. No forbidden artifacts.");
