// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, tick, unmount } from "svelte";
import ThemeEditorPanel from "./ThemeEditorPanel.svelte";
import ThemeImportDialog from "./ThemeImportDialog.svelte";
import ThemeDeleteDialog from "./ThemeDeleteDialog.svelte";
import { getThemeDefinition, parseThemeFile, serializeThemeFile } from "../../theme/themePalette";

vi.mock("@lucide/svelte", () => ({ AlertCircle: () => {}, Check: () => {}, Moon: () => {}, Palette: () => {}, Sun: () => {}, X: () => {}, ClipboardPaste: () => {}, FileJson: () => {}, Upload: () => {}, Trash2: () => {} }));

const GROVE_THEME = getThemeDefinition("grove")!;
let component: ReturnType<typeof mount> | undefined;
afterEach(async () => { if (component) await unmount(component); component = undefined; document.body.replaceChildren(); vi.restoreAllMocks(); });

function button(text: string) {
  return [...document.querySelectorAll("button")].find((entry) => entry.textContent?.trim() === text)!;
}

function edit(label: string, value: string, event = "input") {
  const field = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[aria-label="${label}"]`)!;
  field.value = value;
  field.dispatchEvent(new Event(event, { bubbles: true }));
  flushSync();
}

function chooseFile(name: string) {
  const contents = Promise.withResolvers<string>();
  const file = new File([], name);
  vi.spyOn(file, "text").mockReturnValue(contents.promise);
  const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
  const files = new DataTransfer();
  files.items.add(file);
  input.files = files.files;
  input.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  return contents;
}

function themeJson(name: string) {
  return JSON.stringify({ version: 1, name, appearance: "dark", colors: { canvas: "#171717" } });
}

describe("theme dialog interactions", () => {
  it("derives the ID from the whole name until manually edited and submits through the form", () => {
    const onSave = vi.fn();
    component = mount(ThemeEditorPanel, { target: document.body, props: { onSave } });
    flushSync();
    const id = document.querySelector<HTMLInputElement>('[aria-label="Theme id"]')!;
    edit("Theme name", "Forest");
    expect(id.value).toBe("forest");
    edit("Theme name", "Blue Sky");
    expect(id.value).toBe("blue-sky");
    edit("Theme id", "custom-id");
    edit("Theme name", "Clear Sky");
    expect(id.value).toBe("custom-id");
    const submitter = button("Create theme");
    expect(submitter.type).toBe("submit");
    expect(submitter.form).toBe(id.form);
    id.form!.requestSubmit(submitter);
    expect(onSave).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "custom-id", label: "Clear Sky" }));
  });

  it("previews typed colors, picker changes and graph lanes without discarding the other palette", () => {
    const onSave = vi.fn(), onPreview = vi.fn();
    component = mount(ThemeEditorPanel, { target: document.body, props: { onSave, onPreview } });
    flushSync();
    edit("light canvas CSS color", "#123456");
    edit("light accent color picker", "#abcdef", "change");
    expect(onPreview).toHaveBeenLastCalledWith(expect.objectContaining({ canvas: "#123456", accent: "#abcdef" }), "light");
    expect(document.querySelector<HTMLInputElement>('[aria-label="light accent CSS color"]')!.value).toBe("#abcdef");
    document.querySelector<HTMLButtonElement>("fieldset button:last-child")!.click();
    flushSync();
    edit("dark graph lane 9 color", "#654321");
    expect(onPreview).toHaveBeenLastCalledWith(expect.objectContaining({ graphLane9: "#654321" }), "dark");
    button("Create theme").click();
    expect(onSave.mock.calls[0][0]).toMatchObject({
      appearance: "dark", colors: { graphLane9: "#654321" },
      variants: { light: { canvas: "#123456", accent: "#abcdef" } },
    });
  });

  it("does not silently save the previous palette when a color field is invalid", () => {
    const onSave = vi.fn();
    component = mount(ThemeEditorPanel, { target: document.body, props: { open: true, onSave } }); flushSync();
    edit("light canvas CSS color", "#ffffff;");
    button("Create theme").click(); flushSync();
    expect(onSave).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Enter a valid CSS color");
  });
  it("keeps authored OKLCH colors when an existing theme is saved without color edits", () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    const theme = { ...GROVE_THEME, id: "personal-grove", label: "Personal Grove" };
    const onSave = vi.fn();
    component = mount(ThemeEditorPanel, { target: document.body, props: { open: true, theme, onSave } }); flushSync();
    expect(document.querySelector("dialog")!.open).toBe(true);
    expect(document.querySelector<HTMLInputElement>('[aria-label="light canvas CSS color"]')!.value).toBe(theme.colors.canvas);
    button("Save changes").click(); flushSync();
    expect(onSave).toHaveBeenCalledOnce();
    expect(onSave.mock.calls[0][0].colors).toEqual(theme.colors);
    expect(onSave.mock.calls[0][0].variants).toEqual(theme.variants);
  });

  it("validates imports and preserves the palette through the modal confirmation", () => {
    const onImported = vi.fn(), onClose = vi.fn();
    component = mount(ThemeImportDialog, { target: document.body, props: { open: true, onImported, onClose } }); flushSync();
    const theme = parseThemeFile({ version: 1, id: "imported-grove", name: "Imported Grove", appearance: "light", colors: GROVE_THEME.colors, variants: GROVE_THEME.variants });
    edit("Theme JSON", serializeThemeFile(theme));
    const submit = button("Import theme");
    expect(submit.disabled).toBe(false);
    submit.click();
    expect(onImported).toHaveBeenCalledExactlyOnceWith(theme);
    expect(onClose).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledBefore(onImported);
  });

  it("disables the previous file immediately and ignores reads that finish out of order", async () => {
    const onImported = vi.fn();
    component = mount(ThemeImportDialog, { target: document.body, props: { onImported } });
    flushSync();
    button("Choose file").click(); flushSync();
    const submit = button("Import theme");
    chooseFile("first.json").resolve(themeJson("First"));
    await tick();
    expect(submit.disabled).toBe(false);
    const slow = chooseFile("slow.json");
    expect(submit.disabled).toBe(true);
    expect(document.querySelector('[role="status"]')).toBeNull();
    submit.click();
    expect(onImported).not.toHaveBeenCalled();
    const failed = chooseFile("failed.json");
    chooseFile("last.json").resolve(themeJson("Last"));
    await tick();
    slow.resolve(themeJson("Slow"));
    failed.reject(new Error("Late failure"));
    await tick();
    expect(document.querySelector('[role="alert"]')).toBeNull();
    submit.click();
    expect(onImported).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "last" }));
  });

  it("ignores pending file reads after switching to pasted JSON and clears the file tab", async () => {
    const onImported = vi.fn();
    component = mount(ThemeImportDialog, { target: document.body, props: { onImported } });
    flushSync();
    button("Choose file").click(); flushSync();
    const slow = chooseFile("slow.json");
    button("Paste JSON").click(); flushSync();
    edit("Theme JSON", themeJson("Pasted"));
    slow.resolve(themeJson("Slow"));
    await tick();
    expect(document.querySelector("textarea")!.value).toBe(themeJson("Pasted"));
    button("Choose file").click(); flushSync();
    expect(button("Import theme").disabled).toBe(true);
    expect(document.body.textContent).not.toContain("slow.json");
    button("Paste JSON").click(); flushSync();
    button("Import theme").click();
    expect(onImported).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "pasted" }));
  });

  it("treats Escape as cancellation without deleting a theme", async () => {
    const onCancel = vi.fn(), onConfirm = vi.fn();
    component = mount(ThemeDeleteDialog, { target: document.body, props: { theme: GROVE_THEME, onCancel, onConfirm } }); flushSync();
    await Promise.resolve();
    expect(document.activeElement?.textContent?.trim()).toBe("Cancel");
    const event = new Event("cancel", { cancelable: true });
    document.querySelector("dialog")!.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(onCancel).toHaveBeenCalledOnce();
    expect(onConfirm).not.toHaveBeenCalled();
  });
});
