import readline from 'node:readline';
import type { InboundMessage, MessagingChannel } from './types.ts';

/** Kanal fürs lokale Testen ohne WhatsApp: liest stdin, schreibt stdout. */
export class ConsoleChannel implements MessagingChannel {
  async start(onMessage: (m: InboundMessage) => void) {
    const rl = readline.createInterface({ input: process.stdin });
    rl.on('line', (line) => line.trim() && onMessage({ text: line.trim(), at: Date.now() }));
    console.log('Konsolen-Kanal aktiv. Schreib einfach los.');
  }
  async send(text: string) {
    console.log(`\n🤖 ${text}\n`);
  }
  status() {
    return 'Konsole';
  }
}
