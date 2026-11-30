import { beforeEach, describe, expect, it, vi } from "vitest";

function storage(): Storage {
  const held = new Map<string, string>();
  return {
    get length() {
      return held.size;
    },
    clear: () => held.clear(),
    getItem: (key) => held.get(key) ?? null,
    key: (index) => [...held.keys()][index] ?? null,
    removeItem: (key) => void held.delete(key),
    setItem: (key, value) => void held.set(key, value),
  };
}

let session: Storage;
let local: Storage;

beforeEach(() => {
  session = storage();
  local = storage();
  vi.stubGlobal("window", { sessionStorage: session, localStorage: local });
  vi.resetModules();
});

const load = () => import("./askKey");

describe("viewer key", () => {
  it("keeps a key for the session unless asked to remember it", async () => {
    const { saveKey } = await load();
    saveKey({ key: "sk-ant-session1", model: "claude-opus-5-5", remembered: false });
    expect(session.getItem("agave-dashboard-ask-key")).toContain("sk-ant-session1");
    expect(local.getItem("agave-dashboard-ask-key")).toBeNull();
    saveKey({ key: "sk-ant-device12", model: "claude-opus-5-5", remembered: true });
    expect(local.getItem("agave-dashboard-ask-key")).toContain("sk-ant-device12");
    expect(session.getItem("agave-dashboard-ask-key")).toBeNull();
  });

  it("reads a kept key back, the session's first, and forgets both", async () => {
    session.setItem("agave-dashboard-ask-key", JSON.stringify({ key: "sk-ant-session1", model: "claude-opus-5-5" }));
    local.setItem("agave-dashboard-ask-key", JSON.stringify({ key: "sk-ant-device12", model: "claude-opus-5-5" }));
    const { current, forgetKey } = await load();
    expect(current()).toEqual({ key: "sk-ant-session1", model: "claude-opus-5-5", remembered: false });
    forgetKey();
    expect(current()).toBeNull();
    expect(session.getItem("agave-dashboard-ask-key")).toBeNull();
    expect(local.getItem("agave-dashboard-ask-key")).toBeNull();
  });

  it("refuses a key with spaces or a model id with other marks", async () => {
    const { fits } = await load();
    expect(fits("sk-ant two", "claude-opus-5-5")).toBe(false);
    expect(fits("short", "claude-opus-5-5")).toBe(false);
    expect(fits("sk-ant-session1", "claude opus")).toBe(false);
    expect(fits("sk-ant-session1", "claude-sonnet-5-5")).toBe(true);
  });

  it("works without storage", async () => {
    vi.stubGlobal("window", {
      get sessionStorage(): Storage {
        throw new Error("refused");
      },
      get localStorage(): Storage {
        throw new Error("refused");
      },
    });
    vi.resetModules();
    const { saveKey, forgetKey } = await load();
    expect(() => saveKey({ key: "sk-ant-session1", model: "claude-opus-5-5", remembered: true })).not.toThrow();
    expect(() => forgetKey()).not.toThrow();
  });

  it("drops a key another tab forgot", async () => {
    const handlers: ((event: StorageEvent) => void)[] = [];
    local.setItem("agave-dashboard-ask-key", JSON.stringify({ key: "sk-ant-device12", model: "claude-opus-5-5" }));
    vi.stubGlobal("window", {
      sessionStorage: session,
      localStorage: local,
      addEventListener: (_: string, handler: (event: StorageEvent) => void) => handlers.push(handler),
      removeEventListener: () => undefined,
    });
    vi.resetModules();
    const { current, onKeyChange } = await load();
    expect(current()?.key).toBe("sk-ant-device12");
    let heard = 0;
    onKeyChange(() => {
      heard += 1;
    });
    local.removeItem("agave-dashboard-ask-key");
    handlers[0]({ key: "agave-dashboard-ask-key" } as StorageEvent);
    expect(current()).toBeNull();
    expect(heard).toBe(1);
  });
});
