import { beforeAll, beforeEach, expect, it, vi } from "vitest";

const dialog = vi.hoisted(() => ({ save: vi.fn(), open: vi.fn() }));
const invoke = vi.hoisted(() => vi.fn(async (_cmd: string, args: { dir: string; filename: string }) => `${args.dir}\\${args.filename}`));
vi.mock("@tauri-apps/plugin-dialog", () => dialog);
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openPath: vi.fn() }));
vi.mock("../nativePlatform", () => ({ isNativeApp: () => false, saveNativeBytes: vi.fn() }));

let saveBytes: typeof import("../localPaths").saveBytes;
beforeAll(async () => {
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  ({ saveBytes } = await import("../localPaths"));
});
beforeEach(() => { dialog.save.mockReset(); invoke.mockClear(); });

it("asks for a PDF and keeps .pdf when Windows hands the name back without it", async () => {
  dialog.save.mockResolvedValue("C:\\Users\\me\\Desktop\\LPO-02-2026");
  await expect(saveBytes("LPO-02-2026.pdf", new Uint8Array([1]))).resolves.toBe("C:\\Users\\me\\Desktop\\LPO-02-2026.pdf");
  expect(dialog.save).toHaveBeenCalledWith({ defaultPath: "LPO-02-2026.pdf", filters: [{ name: "PDF file", extensions: ["pdf"] }] });
});

it("leaves a name that already ends in the file type alone", async () => {
  dialog.save.mockResolvedValue("D:/exports/Book.XLSX");
  await expect(saveBytes("Book.xlsx", new Uint8Array([1]))).resolves.toBe("D:/exports\\Book.XLSX");
});

it("suggests a name without slashes, which the dialog would read as folders", async () => {
  dialog.save.mockResolvedValue("C:\\Users\\me\\Desktop\\INV-2026-001.pdf");
  await saveBytes("INV/2026/001.pdf", new Uint8Array([1]));
  expect(dialog.save.mock.calls[0][0].defaultPath).toBe("INV-2026-001.pdf");
});

it("returns null when the dialog is cancelled", async () => {
  dialog.save.mockResolvedValue(null);
  await expect(saveBytes("po.pdf", new Uint8Array([1]))).resolves.toBeNull();
  expect(invoke).not.toHaveBeenCalled();
});
