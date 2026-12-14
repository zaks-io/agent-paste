import { unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { buildRevisionZip } from "./generate-zip.js";

describe("buildRevisionZip", () => {
  it("packages revision files into a zip archive", () => {
    const zip = buildRevisionZip([
      { path: "index.html", bytes: new TextEncoder().encode("<html></html>") },
      { path: "assets/app.js", bytes: new TextEncoder().encode("console.log('ok')") },
    ]);
    expect(zip.byteLength).toBeGreaterThan(0);
    expect(zip[0]).toBe(0x50);
    expect(zip[1]).toBe(0x4b);
  });

  it("deflates text entries, stores already-compressed ones, and round-trips every file", () => {
    const html = new TextEncoder().encode("<p>repeated</p>".repeat(1000));
    const png = crypto.getRandomValues(new Uint8Array(4096));
    const zip = buildRevisionZip([
      { path: "index.html", bytes: html },
      { path: "images/photo.png", bytes: png },
    ]);

    const compression: Record<string, number> = {};
    const files = unzipSync(zip, {
      filter: (file) => {
        compression[file.name] = file.compression;
        return true;
      },
    });

    expect(compression).toEqual({ "index.html": 8, "images/photo.png": 0 });
    expect(files["index.html"]).toEqual(html);
    expect(files["images/photo.png"]).toEqual(png);
    expect(zip.byteLength).toBeLessThan(png.byteLength + html.byteLength / 10);
  });

  it("writes each entry's flags, CRC and sizes identically in its local and central headers", () => {
    const zip = buildRevisionZip([
      { path: "index.html", bytes: new TextEncoder().encode("<p>repeated</p>".repeat(100)) },
      { path: "images/photo.png", bytes: crypto.getRandomValues(new Uint8Array(512)) },
      { path: "empty.txt", bytes: new Uint8Array(0) },
    ]);
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    const end = zip.byteLength - 22;
    expect(view.getUint32(end, true)).toBe(0x06054b50);
    const count = view.getUint16(end + 10, true);
    expect(count).toBe(3);

    let central = view.getUint32(end + 16, true);
    for (let entry = 0; entry < count; entry++) {
      expect(view.getUint32(central, true)).toBe(0x02014b50);
      const local = view.getUint32(central + 42, true);
      expect(view.getUint32(local, true)).toBe(0x04034b50);
      const flags = view.getUint16(local + 6, true);
      // Bit 3 means sizes follow the data in a descriptor; 7-Zip rejects a mismatch between headers.
      expect(flags & 0x8).toBe(0);
      expect(view.getUint16(central + 8, true)).toBe(flags);
      for (const [centralOffset, localOffset] of [
        [16, 14],
        [20, 18],
        [24, 22],
      ] as const) {
        expect(view.getUint32(local + localOffset, true)).toBe(view.getUint32(central + centralOffset, true));
      }
      central +=
        46 +
        view.getUint16(central + 28, true) +
        view.getUint16(central + 30, true) +
        view.getUint16(central + 32, true);
    }
  });

  it("packages __proto__ paths without polluting Object.prototype", () => {
    const pollutionProbe = "ap23BundleZipProtoProbe";
    expect((Object.prototype as Record<string, unknown>)[pollutionProbe]).toBeUndefined();

    const zip = buildRevisionZip([{ path: "__proto__", bytes: new Uint8Array([1]) }]);

    const names: string[] = [];
    unzipSync(zip, {
      filter: (file) => {
        names.push(file.name);
        return false;
      },
    });
    expect(names).toEqual(["__proto__"]);
    expect((Object.prototype as Record<string, unknown>)[pollutionProbe]).toBeUndefined();
  });

  it("rejects duplicate revision paths deterministically", () => {
    const bytes = new TextEncoder().encode("x");
    expect(() =>
      buildRevisionZip([
        { path: "index.html", bytes },
        { path: "index.html", bytes },
      ]),
    ).toThrow("duplicate_revision_path:index.html");
  });
});
