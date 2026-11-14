/**
 * Client-safe generator constants and data shapes.
 *
 * This module is imported by route and component code that runs in the
 * browser (the generator form, the tone picker, the saved-history page), so
 * it must never import anything server-only — no database driver, no server
 * functions with server-only module graphs. It holds exactly the tone list
 * and the plain data types shared between the client and the generation
 * server function in `~/lib/generator`.
 */

export type ToneId = "confident" | "friendly" | "technical" | "playful";

export const TONES: { id: ToneId; label: string; hint: string }[] = [
  { id: "confident", label: "Confident & premium", hint: "Assured, understated, no hype" },
  { id: "friendly", label: "Friendly & casual", hint: "Warm, everyday, like a shop owner talking" },
  { id: "technical", label: "Technical & precise", hint: "Spec-led, matter-of-fact, for considered buyers" },
  { id: "playful", label: "Playful", hint: "Light and witty, still clear" },
];

export type GenerationInput = {
  productName: string;
  category: string;
  rawNotes: string;
  targetCustomer: string;
  tone: ToneId;
  includeWords: string;
};

export type CopyBlocks = {
  title: string;
  bullets: string[];
  description: string;
  metaDescription: string;
};
