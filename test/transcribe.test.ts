import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Transcriber, cleanTranscript, voiceForAgent } from '../src/channel/transcribe.ts';

const hasFfmpeg = (() => {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

describe('cleanTranscript', () => {
  it('entfernt Whisper-Markierungen und fügt Zeilen zusammen', () => {
    expect(cleanTranscript('\n Kauf bitte Milch\n [BLANK_AUDIO]\n und Brot. \n(Musik)\n')).toBe('Kauf bitte Milch und Brot.');
    expect(cleanTranscript('[BLANK_AUDIO]\n')).toBe('');
    expect(cleanTranscript(' *Piepsen*\n')).toBe('');
    expect(cleanTranscript('Das ist *wirklich* wichtig')).toBe('Das ist *wirklich* wichtig');
  });
  it('kennzeichnet Sprachnachrichten für den Agent', () => {
    expect(voiceForAgent('Hallo')).toMatch(/^\[Sprachnachricht.*\]\nHallo$/);
  });
});

describe('Transcriber', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prince-test-'));
  const model = path.join(dir, 'model.bin');
  fs.writeFileSync(model, '');
  // Ersatz für whisper-cli: prüft, dass ein 16-kHz-WAV ankommt, und gibt festen Text aus.
  const bin = path.join(dir, 'whisper-cli');
  fs.writeFileSync(
    bin,
    `#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = "-f" ] && f="$2"; shift; done\nhead -c 44 "$f" | od -An -tu4 -j24 -N4 | grep -q 16000 || exit 3\necho " Termin morgen um neun."\necho "[BLANK_AUDIO]"\n`,
  );
  fs.chmodSync(bin, 0o755);
  const opts = { bin, model, language: 'de', threads: 1, maxSeconds: 30 };

  it('meldet fehlendes Modell', () => {
    expect(new Transcriber({ ...opts, model: path.join(dir, 'fehlt.bin') }).problem()).toMatch(/Modell fehlt/);
    expect(new Transcriber(opts).problem()).toBeUndefined();
  });

  it('lehnt zu lange Sprachnachrichten ab', async () => {
    await expect(new Transcriber(opts).transcribe(Buffer.from(''), 31)).rejects.toThrow(/zu lang/);
  });

  it.skipIf(!hasFfmpeg)('wandelt OGG/Opus um und liefert bereinigten Text', async () => {
    const ogg = path.join(dir, 'voice.ogg');
    execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'libopus', ogg]);
    const t = new Transcriber(opts);
    const [a, b] = await Promise.all([t.transcribe(fs.readFileSync(ogg), 1), t.transcribe(fs.readFileSync(ogg), 1)]);
    expect(a).toBe('Termin morgen um neun.');
    expect(b).toBe(a);
  });
});
