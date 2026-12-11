export type InboundMessage = {
  text: string;
  at: number;
  /** true, wenn der Text aus einer transkribierten Sprachnachricht stammt. */
  voice?: boolean;
};

export interface MessagingChannel {
  start(onMessage: (msg: InboundMessage) => void): Promise<void>;
  /** Sendet eine Nachricht an den Besitzer. */
  send(text: string): Promise<void>;
  status(): string;
  /** Optional: Nachricht im Namen des Besitzers an eine andere Nummer. Gibt die Ziel-JID zurück. */
  sendToNumber?(phone: string, text: string): Promise<string>;
  /** Optional: Gruppen, in denen der Besitzer Mitglied ist. */
  listGroups?(): Promise<{ jid: string; name: string }[]>;
  /** Optional: Nachricht im Namen des Besitzers in eine Gruppe (JID aus listGroups). */
  sendToGroup?(jid: string, text: string): Promise<void>;
}
