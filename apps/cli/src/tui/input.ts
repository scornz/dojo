import { StringDecoder } from 'node:string_decoder';

export type Key =
  | 'up'
  | 'down'
  | 'left'
  | 'right'
  | 'home'
  | 'end'
  | 'pageUp'
  | 'pageDown'
  | 'tab'
  | 'backTab'
  | 'enter'
  | 'escape'
  | 'backspace'
  | 'delete'
  | 'interrupt';
export type Input =
  | { key: Key }
  | { text: string; paste?: boolean }
  | { mouse: 'click' | 'move' | 'wheel'; x: number; y: number; delta: number };
const sequences: Record<string, Key> = {
  A: 'up',
  B: 'down',
  C: 'right',
  D: 'left',
  H: 'home',
  F: 'end',
  Z: 'backTab',
  '1~': 'home',
  '4~': 'end',
  '7~': 'home',
  '8~': 'end',
  '5~': 'pageUp',
  '6~': 'pageDown',
  '3~': 'delete',
};
const single: Record<string, Key> = {
  '\x03': 'interrupt',
  '\x04': 'interrupt',
  '\r': 'enter',
  '\n': 'enter',
  '\t': 'tab',
  '\x08': 'backspace',
  '\x7f': 'backspace',
};

export class InputDecoder {
  private utf8 = new StringDecoder('utf8');
  private buffer = '';
  private escapeTimer?: ReturnType<typeof setTimeout>;
  private paste: string | undefined;
  constructor(private readonly emit: (input: Input) => void) {}

  reset(): void {
    clearTimeout(this.escapeTimer);
    this.buffer = '';
    this.paste = undefined;
    this.utf8 = new StringDecoder('utf8');
  }

  feed(chunk: Buffer | string): void {
    clearTimeout(this.escapeTimer);
    this.buffer += typeof chunk === 'string' ? chunk : this.utf8.write(chunk);
    while (this.buffer) {
      if (this.paste !== undefined) {
        const end = this.buffer.indexOf('\x1b[201~');
        if (end < 0) {
          // Retain enough bytes to recognize a delimiter split across reads.
          const cut = Math.max(0, this.buffer.length - 5);
          this.paste = (this.paste + this.buffer.slice(0, cut)).slice(0, 4096);
          this.buffer = this.buffer.slice(cut);
          return;
        }
        const value = (this.paste + this.buffer.slice(0, end)).slice(0, 4096);
        this.paste = undefined;
        this.buffer = this.buffer.slice(end + 6);
        this.emit({ text: value, paste: true });
        continue;
      }
      if (this.buffer[0] !== '\x1b') {
        const char = String.fromCodePoint(this.buffer.codePointAt(0)!);
        this.buffer = this.buffer.slice(char.length);
        if (single[char]) this.emit({ key: single[char] });
        else if (char >= ' ' && !/[\u007f-\u009f]/u.test(char)) this.emit({ text: char });
        continue;
      }
      if (this.buffer.length === 1) {
        this.escapeTimer = setTimeout(() => {
          this.buffer = '';
          this.emit({ key: 'escape' });
        }, 40);
        return;
      }
      if (this.buffer.startsWith('\x1b[')) {
        const sequence = /^\x1b\[([0-?]*)([ -/]*)([@-~])/.exec(this.buffer);
        if (!sequence) {
          if (this.buffer.length > 80) this.buffer = '';
          return;
        }
        this.buffer = this.buffer.slice(sequence[0].length);
        const [, params, , final] = sequence;
        if (params === '200' && final === '~') {
          this.paste = '';
          continue;
        }
        if (params.startsWith('<') && (final === 'M' || final === 'm')) {
          const parsed = /^<(\d+);(\d+);(\d+)$/.exec(params);
          if (!parsed || final === 'm') continue;
          const button = Number(parsed[1]),
            x = Number(parsed[2]) - 1,
            y = Number(parsed[3]) - 1;
          if (x < 0 || y < 0) continue;
          if (button & 64) {
            if (!(button & 130)) this.emit({ mouse: 'wheel', x, y, delta: button & 1 ? 1 : -1 });
          } else if (button & 32) this.emit({ mouse: 'move', x, y, delta: 0 });
          else if ((button & 3) === 0) this.emit({ mouse: 'click', x, y, delta: 0 });
        } else {
          const key =
            sequences[params + final] ?? (params.startsWith('1;') ? sequences[final] : undefined);
          if (key) this.emit({ key });
        }
        continue;
      }
      if (this.buffer[1] === 'O') {
        if (this.buffer.length < 3) return;
        const key = sequences[this.buffer[2]];
        this.buffer = this.buffer.slice(3);
        if (key) this.emit({ key });
        continue;
      }
      this.buffer = this.buffer.slice(1);
      this.emit({ key: 'escape' });
    }
  }
}
