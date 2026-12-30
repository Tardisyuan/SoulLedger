import { expect, it } from "vitest";
import { foldForSearch } from "../scriptVariants";

it("繁简两写折成同一串,长度不变,别的字不动", () => {
  expect(foldForSearch("殺盜邪淫")).toBe(foldForSearch("杀盗邪淫"));
  expect(foldForSearch("頭髮")).toBe("头发");
  expect(foldForSearch("Heart 殺 42")).toBe("heart 杀 42");
  expect(foldForSearch("善")).not.toBe(foldForSearch("恶"));
  const text = "見財不取,發心";
  expect(foldForSearch(text)).toHaveLength(text.length);
});
