import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { config } from "./config.js";

export type PromptTemplate = {
  id: string;
  name: string;
  prompt: string;
  model?: string;
  aspect?: string;
  quality?: "1k" | "2k";
  createdAt: number;
};

function writeAtomic(file: string, content: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}

class TemplateStore {
  private items: PromptTemplate[] = [];

  load() {
    const file = path.resolve(config.templatesFile);
    if (!fs.existsSync(file)) {
      this.items = [
        {
          id: "tpl-cinematic",
          name: "Cinematic Forest Cabin",
          prompt: "a cozy wooden cabin in a snowy pine forest at twilight, warm glowing windows, cinematic lighting, 35mm film grain",
          model: "nano-banana-3",
          aspect: "16:9",
          quality: "2k",
          createdAt: Date.now(),
        },
        {
          id: "tpl-product",
          name: "Minimal Product Shot",
          prompt: "minimalist studio product photography of a matte black wireless headphone on travertine stone, soft diffused daylight, clean shadow",
          model: "nano-banana-2.1",
          aspect: "1:1",
          quality: "2k",
          createdAt: Date.now(),
        },
      ];
      return;
    }
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      this.items = Array.isArray(raw?.templates) ? raw.templates : Array.isArray(raw) ? raw : [];
    } catch {
      this.items = [];
    }
  }

  save() {
    writeAtomic(path.resolve(config.templatesFile), JSON.stringify({ templates: this.items }, null, 2) + "\n");
  }

  all() {
    return this.items.slice();
  }

  add(input: Omit<PromptTemplate, "id" | "createdAt">): PromptTemplate {
    const tpl: PromptTemplate = {
      id: "tpl-" + randomUUID().slice(0, 8),
      name: String(input.name || "").trim().slice(0, 80) || "Untitled",
      prompt: String(input.prompt || "").trim(),
      ...(input.model ? { model: String(input.model) } : {}),
      ...(input.aspect ? { aspect: String(input.aspect) } : {}),
      ...(input.quality === "1k" || input.quality === "2k" ? { quality: input.quality } : {}),
      createdAt: Date.now(),
    };
    this.items.unshift(tpl);
    this.save();
    return tpl;
  }

  remove(id: string): boolean {
    const before = this.items.length;
    this.items = this.items.filter((t) => t.id !== id);
    if (this.items.length !== before) {
      this.save();
      return true;
    }
    return false;
  }

  replaceAll(items: PromptTemplate[]) {
    this.items = items
      .filter((t) => t && typeof t.prompt === "string" && t.prompt.trim())
      .map((t) => ({
        id: typeof t.id === "string" && t.id ? t.id : "tpl-" + randomUUID().slice(0, 8),
        name: String(t.name || "Untitled").slice(0, 80),
        prompt: String(t.prompt),
        ...(t.model ? { model: String(t.model) } : {}),
        ...(t.aspect ? { aspect: String(t.aspect) } : {}),
        ...(t.quality === "1k" || t.quality === "2k" ? { quality: t.quality } : {}),
        createdAt: Number(t.createdAt) || Date.now(),
      }));
    this.save();
  }
}

export const templateStore = new TemplateStore();
