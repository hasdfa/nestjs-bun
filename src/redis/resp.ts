export interface RespFrame {
  type: string;
  value: string | number | null | RespFrame[];
}

interface Aggregate {
  type: string;
  size: number;
  frames: RespFrame[];
}

const invalidFrame = () => new Error('Invalid RESP frame from Redis pattern subscriber');

export class RespParser {
  private pieces: Buffer[] = [];
  private bulkRemaining = 0;
  private readonly aggregates: Aggregate[] = [];

  push(chunk: Buffer, frame: (frame: RespFrame) => void) {
    let offset = 0;
    while (offset < chunk.length) {
      if (this.bulkRemaining) {
        const length = Math.min(this.bulkRemaining, chunk.length - offset);
        this.bulkRemaining -= length;
        const body = this.take(chunk.subarray(offset, offset + length), this.bulkRemaining === 0);
        offset += length;
        if (body) this.emit({ type: '$', value: this.text(body) }, frame);
        continue;
      }

      const newline = chunk.indexOf(10, offset);
      const end = newline < 0 ? chunk.length : newline + 1;
      const line = this.take(chunk.subarray(offset, end), newline >= 0);
      offset = end;
      if (!line) continue;

      const type = String.fromCharCode(line[0]);
      const text = this.text(line).slice(1);
      switch (type) {
        case '+':
        case '-':
          this.emit({ type, value: text }, frame);
          break;
        case '_':
          if (text) throw invalidFrame();
          this.emit({ type, value: null }, frame);
          break;
        case ':':
          this.emit({ type, value: this.integer(text) }, frame);
          break;
        case '$':
        case '*':
        case '>':
        case '%': {
          const length = this.integer(text);
          if (length === -1 && (type === '$' || type === '*')) {
            this.emit({ type, value: null }, frame);
          } else if (length < 0) {
            throw invalidFrame();
          } else if (type === '$') {
            this.bulkRemaining = length + 2;
          } else if (!length) {
            this.emit({ type, value: [] }, frame);
          } else {
            this.aggregates.push({ type, size: type === '%' ? length * 2 : length, frames: [] });
          }
          break;
        }
        default:
          throw invalidFrame();
      }
    }
  }

  private take(piece: Buffer, complete: boolean) {
    if (complete && !this.pieces.length) return piece;
    this.pieces.push(piece);
    if (!complete) return;
    const value = Buffer.concat(this.pieces);
    this.pieces = [];
    return value;
  }

  private text(bytes: Buffer) {
    if (bytes.length < 2 || bytes[bytes.length - 2] !== 13 || bytes[bytes.length - 1] !== 10) throw invalidFrame();
    return bytes.toString('utf8', 0, bytes.length - 2);
  }

  private integer(text: string) {
    const value = Number(text);
    if (!/^-?\d+$/.test(text) || !Number.isSafeInteger(value)) throw invalidFrame();
    return value;
  }

  private emit(frame: RespFrame, receive: (frame: RespFrame) => void) {
    while (this.aggregates.length) {
      const current = this.aggregates[this.aggregates.length - 1];
      current.frames.push(frame);
      if (current.frames.length < current.size) return;
      this.aggregates.pop();
      frame = { type: current.type, value: current.frames };
    }
    receive(frame);
  }
}
