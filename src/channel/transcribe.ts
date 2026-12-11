import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

export type TranscriberOptions = {
  /** Pfad zu whisper-cli aus whisper.cpp (https://github.com/ggml-org/whisper.cpp). */
  bin: string;
  /** Pfad zum ggml-Modell, z. B. ggml-small.bin. */
  model: string;
  /** Sprache, z. B. "de" oder "auto". */
  language: string;
  threads: number;
  /** Längere Sprachnachrichten werden nicht transkribiert. */
  maxSeconds: number;
  ffmpeg?: string;
};

/**
 * Lokale Spracherkennung mit whisper.cpp. Läuft komplett auf dem Server, ohne Cloud-Dienst
 * und ohne Zusatzkosten. WhatsApp-Sprachnachrichten (OGG/Opus) werden mit ffmpeg nach
 * 16-kHz-Mono-WAV gewandelt, weil whisper-cli das als Eingabe erwartet.
 * Aufträge laufen nacheinander, damit mehrere Nachrichten den Server nicht überlasten.
 */
export class Transcriber {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private opts: TranscriberOptions) {}

  /** Leer, wenn alles da ist, sonst der Grund, warum nicht transkribiert werden kann. */
  problem(): string | undefined {
    if (!fs.existsSync(this.opts.bin)) return `whisper-cli fehlt (${this.opts.bin})`;
    if (!fs.existsSync(this.opts.model)) return `Whisper-Modell fehlt (${this.opts.model})`;
    return undefined;
  }

  transcribe(audio: Buffer, seconds?: number): Promise<string> {
    const job = this.queue.then(() => this.doTranscribe(audio, seconds));
    this.queue = job.catch(() => undefined);
    return job;
  }

  private async doTranscribe(audio: Buffer, seconds?: number): Promise<string> {
    const problem = this.problem();
    if (problem) throw new Error(problem);
    if (seconds && seconds > this.opts.maxSeconds) {
      throw new Error(`Sprachnachricht zu lang (${seconds} s, erlaubt ${this.opts.maxSeconds} s)`);
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prince-voice-'));
    try {
      const input = path.join(dir, 'in.ogg');
      const wav = path.join(dir, 'in.wav');
      fs.writeFileSync(input, audio);
      await run(
        this.opts.ffmpeg ?? 'ffmpeg',
        ['-nostdin', '-loglevel', 'error', '-i', input, '-t', String(this.opts.maxSeconds), '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', wav],
        { timeout: 60_000 },
      );
      const { stdout } = await run(
        this.opts.bin,
        ['-m', this.opts.model, '-l', this.opts.language, '-t', String(this.opts.threads), '-nt', '-np', '-f', wav],
        // grob: auch langsame CPUs schaffen das Modell "small" in weniger als 1× Echtzeit × 4
        { timeout: Math.max(120_000, this.opts.maxSeconds * 4_000), maxBuffer: 4 * 1024 * 1024 },
      );
      return cleanTranscript(stdout);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

/** Entfernt Leerzeilen und Whisper-Markierungen wie "[BLANK_AUDIO]", "(Musik)" oder "*Piepsen*". */
export function cleanTranscript(raw: string): string {
  return raw
    .split('\n')
    .map((l) => l.replace(/\[[A-Z_ ]+\]/g, '').trim())
    // Geräusch-Markierungen wie "(Musik)", "[Applaus]" oder "*Piepsen*" sind kein gesprochener Text
    .filter((l) => l && !/^(\([^)]*\)|\[[^\]]*\]|\*[^*]*\*)$/.test(l))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Kennzeichnung für den chat-Agent: Der Text kommt aus der Spracherkennung. */
export function voiceForAgent(text: string): string {
  return `[Sprachnachricht, automatisch transkribiert, kann Hörfehler enthalten. Bei Unklarheit kurz nachfragen.]\n${text}`;
}
