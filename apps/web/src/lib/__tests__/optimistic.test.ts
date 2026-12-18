import { afterEach, describe, expect, it, vi } from "vitest";
import { createOptimisticStore, createSaveQueue, nextLoadSeq } from "../optimistic";

afterEach(() => vi.unstubAllGlobals());

describe("createOptimisticStore", () => {
  it("keeps a change until a load that started after its confirmation", () => {
    vi.stubGlobal("window", {});
    const store = createOptimisticStore<string>();
    const shown = store.show("a");
    // Not confirmed yet: every load is missing it.
    expect(store.missing(nextLoadSeq())).toEqual(["a"]);

    const before = nextLoadSeq(); // load started before the server answered
    shown.confirm();
    const after = nextLoadSeq(); // load started after
    expect(store.missing(before)).toEqual(["a"]);
    expect(store.missing(after)).toEqual([]);
  });

  it("replaces the change on confirm(final) and removes it on drop()", () => {
    vi.stubGlobal("window", {});
    const store = createOptimisticStore<string>();
    const a = store.show("a");
    const b = store.show("b");
    const loadSeq = nextLoadSeq();
    a.confirm("a2");
    expect(store.missing(loadSeq)).toEqual(["a2", "b"]);
    b.drop();
    expect(store.missing(loadSeq)).toEqual(["a2"]);
  });

  it("shares one clock between stores", () => {
    vi.stubGlobal("window", {});
    const one = createOptimisticStore<string>();
    const two = createOptimisticStore<string>();
    const x = one.show("x");
    const seq = nextLoadSeq();
    x.confirm();
    const y = two.show("y");
    y.confirm();
    const later = nextLoadSeq();
    expect(one.missing(seq)).toEqual(["x"]);
    expect(two.missing(seq)).toEqual(["y"]);
    expect(one.missing(later)).toEqual([]);
    expect(two.missing(later)).toEqual([]);
  });

  it("hands out no sequence numbers on the server", () => {
    expect(nextLoadSeq()).toBe(0);
  });
});

describe("createSaveQueue", () => {
  const gate = () => {
    let open!: () => void;
    const promise = new Promise<void>((r) => (open = r));
    return { promise, open };
  };

  it("runs one after another, in order", async () => {
    const queue = createSaveQueue();
    const log: string[] = [];
    const g = gate();
    const first = queue.enqueue(async () => {
      log.push("1 start");
      await g.promise;
      log.push("1 end");
      return 1;
    });
    const second = queue.enqueue(async () => {
      log.push("2 start");
      return 2;
    });
    await Promise.resolve();
    expect(log).toEqual(["1 start"]);
    g.open();
    expect(await Promise.all([first, second])).toEqual([1, 2]);
    expect(log).toEqual(["1 start", "1 end", "2 start"]);
  });

  it("a failure rejects its own promise and doesn't block the next", async () => {
    const queue = createSaveQueue();
    const failing = queue.enqueue(async () => {
      throw new Error("nope");
    });
    const next = queue.enqueue(async () => "ok");
    await expect(failing).rejects.toThrow("nope");
    await expect(next).resolves.toBe("ok");
  });

  it("reports whether more work is waiting, already false when the last one's caller continues", async () => {
    const queue = createSaveQueue();
    const g = gate();
    const first = queue.enqueue(() => g.promise);
    const second = queue.enqueue(async () => undefined);
    expect(queue.hasMore()).toBe(true);
    g.open();
    await first;
    expect(queue.hasMore()).toBe(true); // the second is still queued
    await second;
    expect(queue.hasMore()).toBe(false);

    await queue.enqueue(async () => undefined).finally(() => expect(queue.hasMore()).toBe(false));
    await expect(queue.enqueue(() => Promise.reject(new Error("x"))).finally(() => expect(queue.hasMore()).toBe(false))).rejects.toThrow();
  });
});
