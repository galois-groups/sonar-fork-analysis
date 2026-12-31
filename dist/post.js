import { c as cleanUpCheckout, n as reportInterrupted, o as cleanUpSocketDirectory } from "./shared2.js";
// src/post.ts
cleanUpCheckout();
cleanUpSocketDirectory();
await reportInterrupted();
export {};
