export type InboundMessage = { text: string; at: number };

export interface MessagingChannel {
  start(onMessage: (msg: InboundMessage) => void): Promise<void>;
  /** Sendet eine Nachricht an den Besitzer. */
  send(text: string): Promise<void>;
  status(): string;
  /** Optional: Nachricht im Namen des Besitzers an eine andere Nummer. Gibt die Ziel-JID zurück. */
  sendToNumber?(phone: string, text: string): Promise<string>;
}
