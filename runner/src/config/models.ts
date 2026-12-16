import type { ModelRate } from '../sdk/gemini/pricing.js';
import modelsRaw from './models.json' with { type: 'json' };

export type ModelTier = 'deep' | 'fast';

export interface ModelsConfigFile {
  readonly chains: Readonly<Record<ModelTier, readonly string[]>>;
  readonly pricing: Readonly<Record<string, ModelRate>>;
}

export const MODELS_CONFIG: ModelsConfigFile = modelsRaw;

export const MODEL_CHAIN: Readonly<Record<ModelTier, readonly string[]>> = MODELS_CONFIG.chains;

export const GEMINI_MODEL_RATES: Readonly<Record<string, ModelRate>> = MODELS_CONFIG.pricing;
