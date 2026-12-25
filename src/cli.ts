// Entry point. Checks the Node.js version before loading anything that needs a recent runtime.
const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 12)) {
  console.error(`wallet-cli needs Node.js 22.12 or newer (this is ${process.version}). See README.md, "Requirements".`);
  process.exit(1);
}

await import("./main.js");
