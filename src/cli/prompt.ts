import { createInterface, type Interface } from "node:readline/promises";
import { BridgeError } from "../shared/errors.js";

export interface PrompterOptions {
  readonly input?: NodeJS.ReadableStream;
  readonly output?: NodeJS.WritableStream;
}

export class Prompter {
  private readonly rl: Interface;
  private readonly output: NodeJS.WritableStream;

  constructor(options: PrompterOptions = {}) {
    const input = options.input ?? process.stdin;
    const output = options.output ?? process.stdout;
    this.output = output;
    this.rl = createInterface({ input, output });
  }

  async ask(label: string, defaultValue?: string): Promise<string> {
    const suffix = defaultValue === undefined ? "" : ` [${defaultValue}]`;
    const answer = (await this.rl.question(`${label}${suffix}: `)).trim();
    return answer.length > 0 ? answer : (defaultValue ?? "");
  }

  async confirm(label: string, defaultValue: boolean): Promise<boolean> {
    const suffix = defaultValue ? "[Y/n]" : "[y/N]";
    for (;;) {
      const answer = (await this.rl.question(`${label} ${suffix} `)).trim().toLowerCase();
      if (answer.length === 0) return defaultValue;
      if (answer === "y" || answer === "yes") return true;
      if (answer === "n" || answer === "no") return false;
      this.output.write("Please answer y or n.\n");
    }
  }

  write(value: string): void {
    this.output.write(value);
  }

  close(): void {
    this.rl.close();
  }
}

/**
 * Reads a secret without echoing it when attached to a TTY. Non-TTY input is
 * read as a normal line so scripted setup can still work.
 */
export async function askSecret(label: string, defaultValue = ""): Promise<string> {
  const suffix = defaultValue.length === 0 ? "" : " [Enter to keep existing]";
  process.stdout.write(`${label}${suffix}: `);

  if (!process.stdin.isTTY) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const answer = (await rl.question("")).trim();
      return answer.length > 0 ? answer : defaultValue;
    } finally {
      rl.close();
    }
  }

  process.stdin.setRawMode(true);
  process.stdin.resume();

  return new Promise<string>((resolve, reject) => {
    let value = "";

    const cleanup = (): void => {
      process.stdin.off("data", onData);
      process.stdin.setRawMode(false);
      process.stdin.pause();
    };

    const onData = (chunk: Buffer): void => {
      for (const char of chunk.toString("utf8")) {
        if (char === "\r" || char === "\n") {
          cleanup();
          process.stdout.write("\n");
          resolve(value.length > 0 ? value : defaultValue);
          return;
        }
        if (char === "\u0003") {
          cleanup();
          process.stdout.write("\n");
          reject(new BridgeError("Setup cancelled.", { code: "SETUP_CANCELLED" }));
          return;
        }
        if (char === "\u007f" || char === "\b") {
          value = value.slice(0, -1);
          continue;
        }
        if (char >= " ") {
          value += char;
          process.stdout.write("*");
        }
      }
    };

    process.stdin.on("data", onData);
  });
}
