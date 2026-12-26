import { PremiereImportError } from "./document.js";

/**
 * Premiere stores graphic text, caption text and its speech transcript as FlatBuffers. This
 * reads the three shapes those payloads use — tables, vectors of tables and strings — and
 * rejects any offset that leaves the buffer.
 */
export class FlatBuffer {
  constructor(private readonly bytes: Buffer) {}

  u32(at: number): number {
    this.need(at, 4);
    return this.bytes.readUInt32LE(at);
  }

  i64(at: number): bigint {
    this.need(at, 8);
    return this.bytes.readBigInt64LE(at);
  }

  /** Where field `index` of the table at `table` is stored, or undefined when it is absent. */
  field(table: number, index: number): number | undefined {
    this.need(table, 4);
    const vtable = table - this.bytes.readInt32LE(table);
    this.need(vtable, 4);
    const size = this.bytes.readUInt16LE(vtable);
    const slot = 4 + index * 2;
    if (slot + 2 > size) return undefined;
    this.need(vtable, size);
    const offset = this.bytes.readUInt16LE(vtable + slot);
    return offset === 0 ? undefined : table + offset;
  }

  /** The table, vector or string that field `index` points to. */
  child(table: number, index: number): number | undefined {
    const at = this.field(table, index);
    return at === undefined ? undefined : at + this.u32(at);
  }

  /** The tables or strings a vector points to. */
  items(vector: number): number[] {
    const count = this.u32(vector);
    this.need(vector + 4, count * 4);
    return Array.from({ length: count }, (_, index) => vector + 4 + index * 4 + this.u32(vector + 4 + index * 4));
  }

  string(at: number): string {
    const length = this.u32(at);
    this.need(at + 4, length);
    return this.bytes.toString("utf8", at + 4, at + 4 + length);
  }

  private need(at: number, size: number): void {
    if (at < 0 || at + size > this.bytes.length) {
      throw new PremiereImportError(`Encoded payload points outside itself (offset ${at}, ${size} bytes, payload ${this.bytes.length}).`);
    }
  }
}
