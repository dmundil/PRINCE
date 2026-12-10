export const log = (...args: unknown[]) => console.log(new Date().toISOString(), ...args);
export const logError = (...args: unknown[]) => console.error(new Date().toISOString(), ...args);
