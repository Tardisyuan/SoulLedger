import { readStored, readStoredJson, removeStored, writeStored } from "@/src/lib/browserStorage";

describe("browserStorage", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
  });
  afterEach(() => jest.restoreAllMocks());

  it("writes, reads and removes in the store it was asked for, and only there", () => {
    writeStored("local", "k", "L");
    expect([localStorage.getItem("k"), sessionStorage.getItem("k")]).toEqual(["L", null]);
    writeStored("session", "k", "S");
    expect([readStored("local", "k"), readStored("session", "k")]).toEqual(["L", "S"]);
    removeStored("session", "k");
    expect([readStored("local", "k"), readStored("session", "k")]).toEqual(["L", null]);
  });

  it("parses JSON; missing or broken is null", () => {
    writeStored("local", "k", '{"a":[1]}');
    expect(readStoredJson("local", "k")).toEqual({ a: [1] });
    writeStored("local", "k", "{broken");
    expect(readStoredJson("local", "k")).toBeNull();
    expect(readStoredJson("local", "none")).toBeNull();
  });

  it.each(["local", "session"] as const)("never throws when %sStorage itself cannot be read (site data blocked)", (area) => {
    const get = jest.spyOn(window, `${area}Storage`, "get").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    expect(readStored(area, "k")).toBeNull();
    expect(readStoredJson(area, "k")).toBeNull();
    expect(() => writeStored(area, "k", "v")).not.toThrow();
    expect(() => removeStored(area, "k")).not.toThrow();
    expect(get).toHaveBeenCalled();
  });

  it("a full quota is not an exception", () => {
    jest.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    expect(() => writeStored("local", "k", "v")).not.toThrow();
  });
});
