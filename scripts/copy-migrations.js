const fs = require("node:fs");
const path = require("node:path");

const source = path.join(process.cwd(), "src", "infra", "db", "migrations");
const destination = path.join(process.cwd(), "dist", "src", "infra", "db", "migrations");
fs.mkdirSync(destination, { recursive: true });
for (const filename of fs.readdirSync(source)) {
  if (filename.endsWith(".sql")) {
    fs.copyFileSync(path.join(source, filename), path.join(destination, filename));
  }
}
