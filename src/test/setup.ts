import { beforeEach, vi } from "vitest";

// jsdom exposes the dialog element but lacks the native modal methods.
if (!HTMLDialogElement.prototype.showModal) {
  HTMLDialogElement.prototype.showModal = function () {
    if (!this.isConnected) throw new Error("Cannot open a detached dialog");
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
}

beforeEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute("data-theme");
});

// Unit tests opt into bundled firmware explicitly; never fetch network assets.
vi.mock("../rom/bundledRom", () => ({
  loadBundledRom: vi.fn(async () => null),
}));
