/**
 * @jest-environment node
 *
 * A skeleton bar with a fixed width near 393 (`w-96` = 384 px, plus the page's 16 px gutter = 400) pushes the document
 * 7 px wider than the phone while it is on screen (`e2e/gaps-round-surfaces.spec.ts:126`, 2026-10-11 and 10-16).
 * Rule: in the shared skeletons, a fixed width of 20rem (`w-80`) or more must carry `max-w-full`.
 *
 * And there are no route-level `loading.tsx` files (2027-01-02): one placeholder on screen makes React hold the page
 * behind it for 300 ms, so every switch went blank. Without them the old page stays until the new one is ready and
 * `RouteProgress` shows the wait.
 */
import { readFileSync, readdirSync } from "fs";
import { join } from "path";

const FRONTEND = join(__dirname, "..", "..");
const WIDE = /\bw-(80|96|\[\d{3,}px\])(?![\w-])/;

it("gives every wide fixed-width skeleton bar max-w-full", () => {
  const offenders = ["components/ui/skeleton.tsx", "src/components/ui/Spinner.tsx"].flatMap((file) =>
    readFileSync(join(FRONTEND, file), "utf8")
      .split("\n")
      .filter((line) => /className=/.test(line) && WIDE.test(line) && !/\bmax-w-full\b/.test(line)),
  );
  expect(offenders).toEqual([]);
});

it("no route swaps itself for a loading placeholder", () => {
  const files = readdirSync(join(FRONTEND, "app"), { recursive: true }).map(String);
  expect(files.filter((f) => f.endsWith("page.tsx")).length).toBeGreaterThan(20);
  expect(files.filter((f) => /(^|\/)loading\.(tsx|jsx|js)$/.test(f))).toEqual([]);
});
