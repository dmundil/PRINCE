import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { ShopBrowser, classifyClick, isPaymentField, type BrowserConfig } from '../integrations/browser.ts';
import { log } from '../log.ts';

const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });
const safe =
  <A,>(fn: (a: A) => Promise<ReturnType<typeof text>>) =>
  async (a: A) => {
    try {
      return await fn(a);
    } catch (e) {
      return text(`Fehler: ${(e as Error).message.split('\n')[0]}`);
    }
  };

/** Ein Browser pro Prozess: spart RAM/CPU, Logins (Cookies) bleiben im Profil erhalten. */
let shared: ShopBrowser | undefined;
export const sharedBrowser = (cfg: BrowserConfig) => (shared ??= new ShopBrowser(cfg));
export const closeSharedBrowser = async () => shared?.close();

type Approve = (action: string, details: string) => Promise<boolean>;

/**
 * Browser-Werkzeuge für Online-Shops. Kaufen/Bestellen/Bezahlen/Abo fragt im Code um Freigabe,
 * Zahlungsdaten und Passwörter tippt das Modell nie selbst.
 */
export function browserTools(browser: ShopBrowser, approve: Approve, agentName: string): SdkMcpToolDefinition<any>[] {
  const host = (url: string) => {
    try {
      return new URL(url).hostname;
    } catch {
      return url;
    }
  };

  const purchaseApproval = async (label: string, url: string) => {
    const prices = await browser.priceSummary();
    return approve(
      `im Shop ${host(url)} „${label || 'Absenden'}“ klicken (verbindliche Bestellung/Zahlung)`,
      `Seite: ${url}\n${prices ? `\nAuf der Seite:\n${prices}\n` : ''}\nNur „ja“, wenn du das wirklich kaufen willst.`,
    );
  };

  return [
    tool(
      'browser_open',
      'Öffnet eine Webseite (z. B. einen Online-Shop oder dessen Suche) in einem echten Browser und liefert Text und nummerierte Bedienelemente. ' +
        'Tipp: Suchergebnisse direkt per URL öffnen, z. B. https://www.shop.de/suche?q=…',
      { url: z.string() },
      safe(async ({ url }) => {
        log(`Browser: ${agentName} öffnet ${host(url)}`);
        return text(await browser.open(url));
      }),
    ),
    tool('browser_snapshot', 'Liest die aktuelle Seite erneut (Text und Bedienelemente mit ref).', {}, safe(async () => text(await browser.snapshot()))),
    tool(
      'browser_click',
      'Klickt ein Bedienelement (ref aus dem letzten Snapshot). Warenkorb-Buttons sind erlaubt. Kaufen, Bestellen, Bezahlen oder Abo ' +
        'abschließen fragt den Nutzer automatisch um Freigabe; dafür nicht zusätzlich ask_approval nutzen.',
      { ref: z.string().describe('z. B. "12" oder "f1.3" für Elemente in einem Frame') },
      safe(async ({ ref }) => {
        const d = await browser.describe(ref);
        const kind = classifyClick(d.label, { isSubmit: d.isSubmit, url: d.url });
        log(`Browser: ${agentName} klickt „${d.label.slice(0, 60)}“ (${kind}) auf ${host(d.url)}`);
        if (kind === 'purchase' && !(await purchaseApproval(d.label, d.url))) return text('Vom Nutzer abgelehnt, nicht geklickt.');
        if (kind === 'cart' && browser.config.confirmCart && !(await approve(`in den Warenkorb legen (${host(d.url)})`, `„${d.label}“\n${d.url}`)))
          return text('Vom Nutzer abgelehnt, nicht geklickt.');
        await browser.click(ref);
        return text(await browser.snapshot());
      }),
    ),
    tool(
      'browser_type',
      'Tippt Text in ein Eingabefeld (z. B. Suchfeld, Menge, Gutscheincode), optional mit Enter. Keine Passwörter (dafür browser_login) ' +
        'und niemals Zahlungsdaten: Kartennummern, IBAN und Ähnliches gibt der Nutzer selbst ein.',
      { ref: z.string(), text: z.string(), submit: z.boolean().default(false).describe('danach Enter drücken') },
      safe(async ({ ref, text: value, submit }) => {
        const d = await browser.describe(ref);
        if (d.type === 'password') return text('Passwortfelder füllt nur browser_login aus den hinterlegten Zugangsdaten.');
        if (isPaymentField({ autocomplete: d.autocomplete, name: d.name, id: d.id, label: `${d.labels} ${d.placeholder} ${d.label}` }))
          return text('Zahlungsdaten gibt PRINCE nie ein. Bitte den Nutzer, das selbst zu erledigen.');
        if (submit && classifyClick('', { isSubmit: true, url: d.url }) === 'purchase' && !(await purchaseApproval(`Enter in ${d.label || 'Formular'}`, d.url)))
          return text('Vom Nutzer abgelehnt, nichts abgeschickt.');
        await browser.type(ref, value, submit);
        return text(submit ? await browser.snapshot() : 'eingetragen');
      }),
    ),
    tool(
      'browser_select',
      'Wählt eine Option in einer Auswahlliste (z. B. Größe, Menge, Variante).',
      { ref: z.string(), option: z.string().describe('sichtbarer Text oder value der Option') },
      safe(async ({ ref, option }) => text(`gewählt: ${(await browser.select(ref, option)).join(', ')}`)),
    ),
    tool(
      'browser_login',
      'Trägt auf der geöffneten Anmeldeseite Benutzername und Passwort für diesen Shop ein (aus der Konfiguration, du siehst sie nicht). ' +
        'Danach den Anmelden-Button klicken. Für Bestätigungscodes (2FA) den Nutzer per notify fragen.',
      {},
      safe(async () => text(await browser.login())),
    ),
    tool('browser_back', 'Eine Seite zurück.', {}, safe(async () => text(await browser.back()))),
    tool('browser_close', 'Schließt den Browser (spart Speicher). Logins bleiben gespeichert.', {}, safe(async () => (await browser.close(), text('geschlossen')))),
  ];
}
