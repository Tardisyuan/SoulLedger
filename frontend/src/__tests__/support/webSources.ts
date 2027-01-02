/** The web app's own sources, comments stripped, for guards that refuse a direct use of a browser API. */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

const FRONTEND = path.dirname(path.join(__dirname, "..", ".."));
const ROOTS = ["app", "src", "components", "lib"];

/** `(?<![\w*])` keeps `"image/*"` and `"*\/*"` from opening a comment that swallows the code after them. */
export function stripComments(source: string): string {
  return source.replace(/(?<![\w*])\/\*[\s\S]*?\*\//g, "").replace(/(?<![:\w])\/\/[^\n]*/g, "");
}

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === "__tests__" || entry.name === "node_modules") return [];
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return files(full);
    return /\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

export const WEB_SOURCES = ROOTS.flatMap((root) => files(path.join(FRONTEND, root))).map((full) => ({
  file: path.relative(FRONTEND, full).split(path.sep).join("/"),
  source: stripComments(readFileSync(full, "utf8")),
}));
