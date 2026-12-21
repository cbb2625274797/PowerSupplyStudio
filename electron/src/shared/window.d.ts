import type { PssApi } from './pss';

declare global {
  interface Window {
    pss: PssApi;
  }
}

export {};
