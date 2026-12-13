import { SiteAdapter } from "./adapters/types.js";

export type InputChipKind = "instructions" | "result";

export interface InputChipItem {
  id: string;
  kind: InputChipKind;
  label: string;
  content: string;
}

export class InputChipsManager {
  private chips: InputChipItem[] = [];
  private trayEl: HTMLDivElement | null = null;
  private previewEl: HTMLDivElement | null = null;
  private activeAdapter: SiteAdapter | null = null;

  setAdapter(adapter: SiteAdapter | null): void {
    this.activeAdapter = adapter;
    this.render();
  }

  getItems(): readonly InputChipItem[] {
    return this.chips;
  }

  hasChips(): boolean {
    return this.chips.length > 0;
  }

  addChip(item: Omit<InputChipItem, "id"> & { id?: string }): InputChipItem {
    const id = item.id || `chip_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    if (item.kind === "instructions") {
      this.chips = this.chips.filter((c) => c.kind !== "instructions");
    }
    const entry: InputChipItem = {
      id,
      kind: item.kind,
      label: item.label,
      content: item.content,
    };
    this.chips.push(entry);
    this.render();
    return entry;
  }

  removeChip(id: string): void {
    this.chips = this.chips.filter((c) => c.id !== id);
    this.hidePreview();
    this.render();
  }

  clear(): void {
    this.chips = [];
    this.hidePreview();
    this.render();
  }

  flushIntoAdapter(adapter: SiteAdapter | null = this.activeAdapter): string | null {
    if (!adapter || this.chips.length === 0) return null;
    const chipBlocks = this.chips.map((c) => c.content.trim()).filter(Boolean);
    const currentDraft = adapter.getDraftText().trim();
    const parts = [...chipBlocks];
    if (currentDraft) parts.push(currentDraft);
    const merged = parts.join("\n\n");
    const ok = adapter.setDraftText(merged);
    if (ok) {
      this.clear();
      return merged;
    }
    return null;
  }

  private hidePreview(): void {
    if (this.previewEl) {
      this.previewEl.remove();
      this.previewEl = null;
    }
  }

  private togglePreview(chip: InputChipItem): void {
    if (this.previewEl && this.previewEl.dataset.chipId === chip.id) {
      this.hidePreview();
      return;
    }
    this.hidePreview();
    if (!this.trayEl) return;
    const box = document.createElement("div");
    box.className = "localmcp-chip-preview";
    box.dataset.chipId = chip.id;

    const header = document.createElement("div");
    header.className = "localmcp-chip-preview-header";
    const title = document.createElement("span");
    title.textContent = chip.label;
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "localmcp-btn localmcp-btn-ghost";
    closeBtn.textContent = "Close";
    closeBtn.addEventListener("click", () => this.hidePreview());
    header.append(title, closeBtn);

    const body = document.createElement("pre");
    body.className = "localmcp-chip-preview-body";
    body.textContent = chip.content;

    box.append(header, body);
    this.trayEl.appendChild(box);
    this.previewEl = box;
  }

  render(): void {
    const container = this.activeAdapter?.getInputContainer();
    if (!container || this.chips.length === 0) {
      this.trayEl?.remove();
      this.trayEl = null;
      this.previewEl = null;
      return;
    }

    if (!this.trayEl || !this.trayEl.isConnected || this.trayEl.parentElement !== container) {
      this.trayEl?.remove();
      const tray = document.createElement("div");
      tray.className = "localmcp-chips-tray";
      tray.setAttribute("data-localmcp-ui", "chips");
      container.insertBefore(tray, container.firstChild);
      this.trayEl = tray;
    }

    this.trayEl.innerHTML = "";
    this.previewEl = null;

    for (const chip of this.chips) {
      const pill = document.createElement("div");
      pill.className = `localmcp-chip localmcp-chip-${chip.kind}`;
      pill.dataset.chipId = chip.id;

      const labelBtn = document.createElement("button");
      labelBtn.type = "button";
      labelBtn.className = "localmcp-chip-label";
      labelBtn.textContent = chip.label;
      labelBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.togglePreview(chip);
      });

      const removeBtn = document.createElement("button");
      removeBtn.type = "button";
      removeBtn.className = "localmcp-chip-remove";
      removeBtn.setAttribute("aria-label", `Remove ${chip.label}`);
      removeBtn.textContent = "×";
      removeBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.removeChip(chip.id);
      });

      pill.append(labelBtn, removeBtn);
      this.trayEl.appendChild(pill);
    }
  }
}
