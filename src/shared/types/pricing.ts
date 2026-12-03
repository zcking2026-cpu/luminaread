export type PricingStatus = 'priced' | 'local-free' | 'unpriced';
export type PageUsagePricingStatus = PricingStatus | 'mixed' | 'none';

export interface ModelPrice {
  inputPerMillionUsd: number;
  outputPerMillionUsd: number;
}

export interface ResolvedModelPrice extends ModelPrice {
  pricingStatus: PricingStatus;
}
