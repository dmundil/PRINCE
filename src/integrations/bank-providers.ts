import type { BankProvider } from './bank.ts';
import { EnableBanking, ebConfig } from './enablebanking.ts';
import { config } from '../config.ts';

/** Registrierte Bank-Anbindungen (BANK_PROVIDER=<name>). */
export const bankProviders: Record<string, (env: NodeJS.ProcessEnv) => BankProvider> = {
  enablebanking: (env) => new EnableBanking(ebConfig(env, config.dataDir)),
};
