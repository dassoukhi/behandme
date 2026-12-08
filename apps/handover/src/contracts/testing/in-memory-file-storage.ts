import type { FileStorage } from "../application/ports.js";

/** The bucket, in memory. `down`: it answers nothing. `onPut`: runs once an object is written. */
export class InMemoryFileStorage implements FileStorage {
  objects = new Map<string, Uint8Array>();
  down = false;
  onPut: (() => Promise<void>) | null = null;

  async put(key: string, bytes: Uint8Array) {
    this.check();
    await this.onPut?.();
    this.objects.set(key, bytes);
  }

  async get(key: string) {
    this.check();
    return this.objects.get(key) ?? null;
  }

  async delete(keys: string[]) {
    this.check();
    for (const key of keys) this.objects.delete(key);
  }

  private check() {
    if (this.down) throw new Error("The storage does not answer");
  }
}
